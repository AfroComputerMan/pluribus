import type { Database } from "bun:sqlite";
import { createHmac, timingSafeEqual } from "node:crypto";
import { repoName, taskType, taskTypes, web, type WorkItem } from "../../packages/protocol";
import {
  actor,
  envelope,
  factoryLabels,
  issuesNamed,
  issuesToRead,
  labelsFor,
  newsSince,
  onlyFactory,
  stepsFrom,
  stepsToMerge,
  type Happening,
  type Merge,
} from "./github-events";
import type { projects } from "./projects";
import { finished, type AuthenticatedActor, type WorkItemEvent } from "./work-item";
import type { workItems } from "./work-item-store";

type Factory = {
  id: number;
  repo: string;
  db: Database;
  items: ReturnType<typeof workItems>;
};
type Delivery = { id: string; event: string; action: string | null; repository: string | null };
type Row = {
  version: number;
  last: string | null;
  lastAt: number;
  merged: number;
  resetAt: number;
  cancelled: number | null;
  labels: string | null;
};
type Pull = {
  url: string;
  mergedAt: string | null;
  mergedBy: { __typename: string; login: string } | null;
};
type MergedPull = Pull & { updatedAt: string; headRefName: string; body: string };
type Issue = {
  number: number;
  title: string;
  state: string;
  stateReason: string | null;
  updatedAt: string;
  labels: { nodes: { name: string }[] };
  closedByPullRequestsReferences: { nodes: Pull[] };
  timelineItems: {
    nodes: Happening[];
    pageInfo: { hasPreviousPage: boolean; startCursor: string };
  };
};
type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string } };
type Board = Pick<
  ReturnType<typeof projects>,
  "installed" | "connect" | "refresh" | "login" | "webhookSecret"
>;
type Connection = Awaited<ReturnType<Board["connect"]>>;
const kinds: Record<(typeof taskTypes)[number], WorkItem["kind"]> = {
  "Bug fix": "fix",
  Design: "design",
  Feature: "feature",
  Retro: "retro",
  Factory: "factory",
  Task: "task",
};
const maxBody = 256 * 1024;
const maxRejected = 1000;
const maxReads = 5;
const keptDays = 30;
const hour = 3600000;
const minute = 60000;
const reconciler: AuthenticatedActor = { kind: "system", name: "github reconcile" };

const who = "actor{__typename login}";
const pull = "url mergedAt mergedBy{__typename login}";
const fields = (
  before = "",
) => `number title state stateReason updatedAt labels(first:100){nodes{name}}
  closedByPullRequestsReferences(first:100,includeClosedPrs:true){nodes{${pull}}}
  timelineItems(last:100,${before}itemTypes:[LABELED_EVENT,UNLABELED_EVENT,CLOSED_EVENT,REOPENED_EVENT]){pageInfo{hasPreviousPage startCursor} nodes{
    __typename ...on Node{id}
    ...on LabeledEvent{createdAt ${who} label{name}} ...on UnlabeledEvent{createdAt ${who} label{name}}
    ...on ClosedEvent{createdAt ${who}} ...on ReopenedEvent{createdAt ${who}}
  }}`;
const repository = (variables: string, selection: string) =>
  `query($owner:String!,$name:String!,${variables}){repository(owner:$owner,name:$name){databaseId ${selection}}}`;
const paged = (selection: string) => `{pageInfo{hasNextPage endCursor} nodes{${selection}}}`;
const oneIssue = repository(
  "$number:Int!,$before:String",
  `issue(number:$number){${fields("before:$before,")}}`,
);
const labelledIssues = repository(
  "$after:String",
  `issues(first:100,after:$after,states:OPEN,labels:${JSON.stringify(factoryLabels)},orderBy:{field:CREATED_AT,direction:ASC})${paged(fields())}`,
);
const changedIssues = repository(
  "$after:String,$since:DateTime!",
  `issues(first:100,after:$after,filterBy:{since:$since},orderBy:{field:UPDATED_AT,direction:ASC})${paged(fields())}`,
);
const mergedPulls = repository(
  "$after:String",
  `pullRequests(first:100,after:$after,states:MERGED,orderBy:{field:UPDATED_AT,direction:DESC})${paged(pull + " updatedAt headRefName body")}`,
);

function log(event: string, fields: object) {
  console.log(JSON.stringify({ at: new Date().toISOString(), log: event, ...fields }));
}
async function bounded(req: Request) {
  if (Number(req.headers.get("content-length")) > maxBody) return;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of req.body ?? []) {
    size += chunk.length;
    if (size > maxBody) return;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function signed(body: Buffer, header: string | null, secret: string | null | undefined) {
  if (!secret) return false;
  const given = Buffer.from(header?.match(/^sha256=([0-9a-f]{64})$/i)?.[1] ?? "", "hex");
  const own = createHmac("sha256", secret).update(body).digest();
  return given.length === own.length && timingSafeEqual(given, own);
}
const mergeOf = ({ url, mergedAt, mergedBy }: Pull): Merge => ({
  pr: url,
  at: Date.parse(mergedAt ?? ""),
  by: mergedBy ? actor(mergedBy.__typename, mergedBy.login) : reconciler,
});
async function* pages<T>(connection: Connection, query: string, variables = {}) {
  let after: string | null = null;
  do {
    const { issues, pullRequests }: { issues?: Page<T>; pullRequests?: Page<T> } =
      await connection.read(query, { ...variables, after });
    const { nodes, pageInfo } = (issues ?? pullRequests)!;
    yield nodes;
    after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (after);
}

export function githubConnector(
  main: Database,
  board: Board,
  { GITHUB_WEBHOOK_URL, GITHUB_LABEL_REPOS } = process.env,
) {
  if (!web.safeParse(GITHUB_WEBHOOK_URL).success)
    throw Error("Expected GITHUB_WEBHOOK_URL=https://host/webhooks/github");
  const labelRepos = (GITHUB_LABEL_REPOS ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  if (!labelRepos.every((name) => repoName.test(name)))
    throw Error("Expected GITHUB_LABEL_REPOS=owner/repo,owner/repo");
  const factories = new Map<number, Factory>();
  const queues = new Map<number, Promise<boolean>>();
  const due = new Map<string, number>();
  const writable = (id: number) => labelRepos.includes(board.installed(id)?.toLowerCase() ?? "");

  function prepare(db: Database) {
    db.run(
      "CREATE TABLE IF NOT EXISTS deliveries(seq INTEGER PRIMARY KEY,id TEXT,event TEXT,action TEXT,repository TEXT,result TEXT,reason TEXT,at TEXT,payload TEXT)",
    );
    db.run(
      "CREATE UNIQUE INDEX IF NOT EXISTS accepted_once ON deliveries(id) WHERE result='accepted'",
    );
  }
  prepare(main);
  function store(
    db: Database,
    { id, event, action, repository }: Delivery,
    result: "accepted" | "duplicate" | "rejected",
    reason: string,
    payload: string | null = null,
  ) {
    db.run(
      "INSERT INTO deliveries(id,event,action,repository,result,reason,at,payload) VALUES(?,?,?,?,?,?,?,?)",
      [id, event, action, repository, result, reason, new Date().toISOString(), payload],
    );
  }

  const issueUrl = ({ repo }: Factory, number: number | "") =>
    "https://github.com/" + repo + "/issues/" + number;
  function numberOf(factory: Factory, issue: string | null) {
    const base = issueUrl(factory, "");
    if (issue?.toLowerCase().startsWith(base.toLowerCase()))
      return Number(issue.slice(base.length)) || undefined;
  }
  const rowOf = ({ db }: Factory, item: number): Row =>
    db.query<Row, [number]>("SELECT * FROM work_item_github WHERE item=?").get(item) ?? {
      version: 1,
      last: null,
      lastAt: 0,
      merged: 0,
      resetAt: 0,
      cancelled: null,
      labels: null,
    };
  const lastMark = ({ db }: Factory) =>
    db.query<{ seq: number }, []>("SELECT MAX(seq) seq FROM issue_marks").get()!.seq ?? 0;
  const marksOf = ({ db }: Factory, issue: number) =>
    db
      .query<{ seq: number; at: number; merge: string | null; delivery: string }, [number]>(
        "SELECT seq,at,merge,delivery FROM issue_marks WHERE issue=? ORDER BY seq",
      )
      .all(issue);
  function waiting(factory: Factory) {
    const { id, db } = factory;
    const marked = db.query<{ issue: number }, []>("SELECT issue FROM issue_marks").all();
    const moved = db.query<{ issue: string | null }, []>(
      "SELECT issue FROM work_items w LEFT JOIN work_item_github g ON item=id WHERE w.version IS NOT g.version",
    );
    const unwritten = writable(id) ? moved.all() : [];
    return new Set([
      ...marked.map(({ issue }) => issue),
      ...unwritten.map(({ issue }) => numberOf(factory, issue)),
    ]);
  }

  function follow(factory: Factory, issue: Issue, merges: Merge[], reconciling: boolean) {
    const { number, title, state, stateReason } = issue;
    const { db, items } = factory;
    const open = state === "OPEN";
    const labels = onlyFactory(issue.labels.nodes);
    const known = items.find(issueUrl(factory, number));
    if (!known && (!open || !labels.length)) return;
    const kind = kinds[taskType(title)];
    let item = known ?? items.add({ title, kind, issue: issueUrl(factory, number) });
    const row = rowOf(factory, item.id);
    const news = newsSince(issue.timelineItems.nodes, row, board.login()!.replace("[bot]", ""));
    function advance(...steps: WorkItemEvent[]) {
      for (const step of steps) {
        const result = items.apply(item, step, { specRequiredFor: [] });
        if (!("item" in result))
          throw Error("rejected" in result ? result.rejected : "Item changed");
        item = result.item;
      }
    }
    const cancel = (by: AuthenticatedActor): WorkItemEvent => ({
      type: "move",
      to: "cancelled",
      by,
    });
    const added = news.added?.at ?? 0;
    const cutoff = Math.max(row.resetAt, news.reopened?.at ?? 0, item.stage === "done" ? 0 : row.merged);
    const prior = merges.findLast(({ at }) => at < added)?.at ?? 0;
    const previous = Math.max(prior, row.merged < added ? row.merged : 0);
    const latest = merges.at(-1);
    const merged = Math.max(row.merged, latest?.at ?? 0);
    const cancelledLocally = item.stage === "cancelled" && item.version !== row.cancelled;
    const afterFinish = news.added?.fresh && finished(item.stage) && added > row.merged;
    const afterMerge = previous > cutoff && !cancelledLocally;
    const started =
      news.reopened?.fresh ||
      ((afterFinish || afterMerge) && (!open || labels.length || merged >= added));
    const merge =
      latest && latest.at > row.merged
        ? latest
        : started && item.pr
          ? { at: row.merged, pr: item.pr, by: reconciler }
          : undefined;
    const { expected } = news;
    const drift =
      expected && (expected.size !== labels.length || labels.some((name) => !expected.has(name)));
    const changed = news.changed?.fresh || drift;
    const held = !labels.length && changed && !started && !reconciling;
    let { version, cancelled } = row;

    if (known && started) {
      const by = (news.reopened?.fresh ? news.reopened.by : news.added?.by) ?? reconciler;
      if (!finished(item.stage)) advance(cancel(by));
      advance({ type: "reopen", by });
      version = item.version;
    }
    if (open && !finished(item.stage) && !held && (!known || started || changed)) {
      const by = news.changed?.fresh ? news.changed.by : news.reopened?.by;
      advance(...stepsFrom(item, labels, by ?? reconciler));
      version = item.version;
    }
    if (stateReason === "NOT_PLANNED" || stateReason === "DUPLICATE") {
      const by = news.closed?.by ?? reconciler;
      if (item.stage === "done") advance({ type: "reopen", by });
      if (item.stage !== "cancelled") advance(cancel(by));
      cancelled = null;
    } else if (merge && merge.at > cutoff && merge.at >= added) {
      if (item.version === cancelled) advance({ type: "reopen", by: reconciler });
      if (!finished(item.stage)) advance(...stepsToMerge(item.stage, merge.pr, merge.by));
    } else if (!open && reconciling && !finished(item.stage)) {
      advance(cancel(reconciler));
      cancelled = item.version;
    }
    const keep = held && !finished(item.stage);
    const newest = keep ? undefined : news.newest;
    db.run("INSERT OR REPLACE INTO work_item_github VALUES(?,?,?,?,?,?,?,?)", [
      item.id,
      version,
      newest?.id ?? row.last,
      newest ? Date.parse(newest.createdAt) : row.lastAt,
      merged,
      Math.max(cutoff, previous, known ? 0 : added - 1),
      cancelled,
      keep ? row.labels : labels.join(),
    ]);
    if (version !== item.version && !keep) return item;
  }
  async function read(
    factory: Factory,
    connection: Connection,
    number: number,
    pass?: { issue?: Issue; before: number; merges?: Merge[] },
  ) {
    for (let reads = 0; reads < maxReads; reads++) {
      const cached = reads === 0 && pass?.issue;
      const before = cached ? pass.before : lastMark(factory);
      const issue: Issue = cached || (await connection.read(oneIssue, { number })).issue;
      const marks = marksOf(factory, number);
      if (marks.some(({ seq, at }) => seq > before || at > Date.parse(issue.updatedAt))) continue;
      const merges = [
        ...marks.flatMap(({ merge }) => (merge ? [JSON.parse(merge) as Merge] : [])),
        ...(pass?.merges ?? []),
        ...issue.closedByPullRequestsReferences.nodes.map(mergeOf),
      ]
        .filter(({ at }) => at > 0)
        .sort((a, b) => a.at - b.at);
      let page = issue.timelineItems;
      if (page.pageInfo.hasPreviousPage) {
        const known = factory.items.find(issueUrl(factory, number));
        const row = known && rowOf(factory, known.id);
        const merging = merges.some(({ at }) => at > (row?.resetAt ?? 0) && at !== row?.merged);
        while (
          page.pageInfo.hasPreviousPage &&
          (merging || !page.nodes.some(({ id }) => id === row?.last))
        ) {
          const prior = await connection.read(oneIssue, {
            number,
            before: page.pageInfo.startCursor,
          });
          page = prior.issue.timelineItems;
          issue.timelineItems.nodes.unshift(...page.nodes);
        }
        if (marksOf(factory, number).some(({ seq }) => seq > before)) continue;
      }
      return use(factory, connection, issue, merges, !!pass);
    }
    throw Error("GitHub answers with an older issue than its webhook");
  }
  async function use(
    factory: Factory,
    connection: Connection,
    issue: Issue,
    merges: Merge[],
    reconciling: boolean,
  ) {
    if (!board.installed(factory.id)) throw Error("Repository access changed");
    const { db, items } = factory;
    const { number } = issue;
    const item = db
      .transaction(() => {
        db.run("DELETE FROM issue_marks WHERE issue=?", [number]);
        return follow(factory, issue, merges, reconciling);
      })
      .immediate();
    if (!item || !writable(factory.id)) return;
    const labels = onlyFactory(issue.labels.nodes);
    const wanted = labelsFor(item, labels);
    const added = wanted.filter((name) => !labels.includes(name));
    const removed = labels.filter((name) => !wanted.includes(name));
    const path = "/issues/" + number + "/labels";
    const current = () =>
      items.get(item.id)?.version === item.version && !marksOf(factory, number).length;
    if (added.length) await connection.write(current, "POST", path, { labels: added });
    for (const name of removed) await connection.write(current, "DELETE", path + "/" + name);
    db.run("UPDATE work_item_github SET version=?,labels=? WHERE item=?", [
      item.version,
      wanted.join(),
      item.id,
    ]);
    if (added.length || removed.length) log("labels.sync", { item: item.id, added, removed });
  }

  async function receive(req: Request) {
    if (req.method !== "POST") return new Response(null, { status: 404 });
    const header = (name: string) => (req.headers.get(name) ?? "").slice(0, 100);
    const delivery: Delivery = {
      id: header("x-github-delivery"),
      event: header("x-github-event"),
      action: null,
      repository: null,
    };
    function answer(status: number, result: string, reason: string) {
      const { id, event, action } = delivery;
      log("webhook.github", { request_id: id, delivery: id, event, action, result, reason });
      return new Response(null, { status });
    }
    function reject(status: number, reason: string) {
      store(main, delivery, "rejected", reason);
      main.run(
        "DELETE FROM deliveries WHERE result='rejected' AND seq<=(SELECT seq FROM deliveries WHERE result='rejected' ORDER BY seq DESC LIMIT 1 OFFSET ?)",
        [maxRejected],
      );
      return answer(status, "rejected", reason);
    }
    let body: Buffer | undefined;
    try {
      body = await bounded(req);
    } catch {
      return reject(400, "the connection closed early");
    }
    if (!body) return reject(413, "over 256 KB");
    if (!signed(body, req.headers.get("x-hub-signature-256"), board.webhookSecret()))
      return reject(401, "bad signature");
    if (!delivery.id) return reject(400, "no delivery id");
    const text = body.toString();
    let payload;
    try {
      payload = envelope.parse(JSON.parse(text));
    } catch {
      return reject(400, "unreadable payload");
    }
    delivery.action = payload.action ?? null;
    delivery.repository = payload.repository?.full_name ?? null;
    const factory = factories.get(payload.repository?.id ?? 0);
    if (!factory) return reject(202, "no factory for this repository");
    const { db } = factory;
    if (db.query("SELECT 1 FROM deliveries WHERE id=? AND result='accepted'").get(delivery.id)) {
      store(db, delivery, "duplicate", "accepted before");
      return answer(202, "duplicate", "accepted before");
    }
    if (!board.installed(factory.id)) return reject(202, "read-only, or not connected yet");
    try {
      const found = issuesToRead(delivery.event, payload, board.login());
      const issues =
        "none" in found
          ? []
          : found.issues.filter(
              (number) => found.labelled || factory.items.find(issueUrl(factory, number)),
            );
      const reason = "none" in found ? found.none : issues.length ? "issue read" : "no item";
      db.transaction(() => {
        store(db, delivery, "accepted", reason, text);
        if ("none" in found) return;
        for (const number of issues)
          db.run("INSERT INTO issue_marks(issue,at,merge,delivery) VALUES(?,?,?,?)", [
            number,
            found.at,
            found.merge ? JSON.stringify(found.merge) : null,
            delivery.id,
          ]);
      }).immediate();
      for (const number of issues) void drain(factory, number);
      return answer(202, "accepted", reason);
    } catch (error) {
      return reject(500, ("could not be stored: " + error).slice(0, 300));
    }
  }

  const connect = ({ id }: Factory) => board.connect(id, writable(id) ? "write" : "read");
  async function guarded(factory: Factory, issue: number | undefined, job: () => Promise<void>) {
    let request_id;
    try {
      if (issue) request_id = marksOf(factory, issue).at(-1)?.delivery;
      await job();
      return true;
    } catch (error) {
      log("labels.sync", { factory: factory.id, issue, request_id, error: String(error) });
      return false;
    }
  }
  function enqueue(factory: Factory, issue: number | undefined, job: () => Promise<void>) {
    const next = (queues.get(factory.id) ?? Promise.resolve()).then(() =>
      guarded(factory, issue, job),
    );
    queues.set(factory.id, next);
    return next;
  }
  const drain = (factory: Factory, number: number) =>
    enqueue(factory, number, async () => {
      if (waiting(factory).has(number)) await read(factory, await connect(factory), number);
    });
  async function reconcile(factory: Factory) {
    const { db, items } = factory;
    const began = Date.now();
    const since = db.query<{ at: number }, []>("SELECT at FROM last_reconcile").get()?.at ?? 0;
    const connection = await connect(factory);
    const repo = board.installed(factory.id)!;
    const merges = new Map<number, Merge[]>();
    for await (const pulls of pages<MergedPull>(connection, mergedPulls)) {
      const changed = pulls.filter(({ updatedAt }) => Date.parse(updatedAt) >= since);
      for (const pull of changed) {
        const merge = mergeOf(pull);
        for (const number of issuesNamed(pull.headRefName, pull.body, repo)) {
          const list = merges.get(number) ?? [];
          list.push(merge);
          merges.set(number, list);
        }
      }
      if (changed.length < pulls.length) break;
    }
    const before = lastMark(factory);
    const found = new Map<number, Issue>();
    for await (const issues of pages<Issue>(connection, labelledIssues))
      for (const issue of issues) found.set(issue.number, issue);
    const variables = { since: new Date(since).toISOString() };
    for await (const issues of pages<Issue>(connection, changedIssues, variables))
      for (const issue of issues) found.set(issue.number, issue);
    const numbers = waiting(factory);
    for (const [number, issue] of found)
      if (
        (issue.state === "OPEN" && onlyFactory(issue.labels.nodes).length) ||
        items.find(issueUrl(factory, number))
      )
        numbers.add(number);
    for (const item of items.open()) numbers.add(numberOf(factory, item.issue));
    for (const number of merges.keys())
      if (items.find(issueUrl(factory, number))) numbers.add(number);
    let complete = true;
    for (const number of numbers) {
      if (!number) continue;
      const pass = { issue: found.get(number), merges: merges.get(number), before };
      if (!(await guarded(factory, number, () => read(factory, connection, number, pass))))
        complete = false;
    }
    if (complete)
      db.run("INSERT OR REPLACE INTO last_reconcile(rowid,at) VALUES(1,?)", [began - hour]);
  }

  async function discover() {
    if (!(await board.refresh())) due.set("refresh", Date.now() + minute);
  }
  function hourly<T>(key: string, job: () => T) {
    if (Date.now() < (due.get(key) ?? 0)) return;
    due.set(key, Date.now() + hour);
    return job();
  }
  return {
    receive,
    attach(factory: Factory) {
      prepare(factory.db);
      for (const table of [
        "work_item_github(item INTEGER PRIMARY KEY,version INTEGER,last TEXT,lastAt INTEGER,merged INTEGER,resetAt INTEGER,cancelled INTEGER,labels TEXT)",
        "issue_marks(seq INTEGER PRIMARY KEY AUTOINCREMENT,issue INTEGER,at INTEGER,merge TEXT,delivery TEXT)",
        "last_reconcile(at INTEGER)",
      ])
        factory.db.run("CREATE TABLE IF NOT EXISTS " + table);
      factories.set(factory.id, factory);
    },
    moved(id: number, itemId: number) {
      const factory = factories.get(id);
      const number = factory && numberOf(factory, factory.items.get(itemId)?.issue ?? null);
      if (number) return drain(factory, number);
    },
    async tick() {
      const all = [...factories.values()];
      hourly("prune", () => {
        const oldest = new Date(Date.now() - keptDays * 24 * hour).toISOString();
        for (const db of [main, ...all.map((factory) => factory.db)])
          db.run("DELETE FROM deliveries WHERE at<?", [oldest]);
      });
      await hourly("refresh", discover);
      for (const { id } of all) if (!board.installed(id)) due.delete("reconcile " + id);
      const ready = all.filter(({ id }) => board.installed(id));
      await Promise.all(
        ready.map((factory) =>
          hourly("reconcile " + factory.id, () =>
            enqueue(factory, undefined, () => reconcile(factory)),
          ),
        ),
      );
    },
  };
}
