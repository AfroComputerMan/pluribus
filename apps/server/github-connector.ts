import type { Database } from "bun:sqlite";
import { createHmac, timingSafeEqual } from "node:crypto";
import { repoName, taskType, taskTypes, web, type WorkItem } from "../../packages/protocol";
import {
  changeFrom,
  envelope,
  factoryLabels,
  issuesNamed,
  labelsFor,
  onlyFactory,
  stepsFrom,
  stepsToMerge,
  type Change,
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
  labels: string[];
  target: string[] | null;
  version: number;
  seen: number;
  since: number;
};
type Pull = { url: string; mergedAt: string | null };
type MergedPull = Pull & { headRefName: string; body: string };
type Happening = {
  createdAt: string;
  actor: { login: string } | null;
  label?: { name: string };
};
type Issue = {
  number: number;
  title: string;
  state: string;
  stateReason: string | null;
  updatedAt: string;
  labels: { nodes: { name: string }[] };
  closedByPullRequestsReferences: { nodes: Pull[] };
  timelineItems: { nodes: Happening[] };
};
type Page = { nodes: Issue[]; pageInfo: { hasNextPage: boolean; endCursor: string } };
type Board = Pick<
  ReturnType<typeof projects>,
  "installed" | "connect" | "refresh" | "login" | "webhookSecret" | "readOnly"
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

const fields = `number title state stateReason updatedAt labels(first:100){nodes{name}}
  closedByPullRequestsReferences(first:20,includeClosedPrs:true){nodes{url mergedAt}}
  timelineItems(last:100,itemTypes:[LABELED_EVENT,REOPENED_EVENT]){nodes{
    ...on LabeledEvent{createdAt actor{login} label{name}}
    ...on ReopenedEvent{createdAt actor{login}}
  }}`;
const openIssues = `query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){
  databaseId
  issues(first:100,after:$after,states:OPEN,labels:${JSON.stringify(factoryLabels)},orderBy:{field:CREATED_AT,direction:ASC}){
    pageInfo{hasNextPage endCursor} nodes{${fields}}
  }
}}`;
const oneIssue = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){
  databaseId
  issue(number:$number){${fields}}
}}`;
const mergedPulls = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){
  databaseId
  pullRequests(states:MERGED,first:100,orderBy:{field:UPDATED_AT,direction:DESC}){
    nodes{url mergedAt headRefName body}
  }
}}`;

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
function startOf({ timelineItems }: Issue, self: string | undefined) {
  const starts = timelineItems.nodes.filter(
    ({ actor, label }) => actor?.login !== self && (!label || factoryLabels.includes(label.name)),
  );
  return Math.max(0, ...starts.map(({ createdAt }) => Date.parse(createdAt)));
}
function mergedBy(issue: Issue, pulls: MergedPull[], repo: string, since: number) {
  return [
    ...pulls.filter((pull) =>
      issuesNamed(pull.headRefName, pull.body, repo).includes(issue.number),
    ),
    ...issue.closedByPullRequestsReferences.nodes,
  ]
    .map(({ url, mergedAt }) => ({ url, at: Date.parse(mergedAt ?? "") }))
    .filter(({ at }) => at >= since)
    .sort((a, b) => a.at - b.at)
    .at(-1);
}
function explained({ labels, target }: Row, now: string[]) {
  const within = (some: string[], all: string[]) => some.every((name) => all.includes(name));
  return (within(now, labels) && within(labels, now)) || (!!target && within(target, now));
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
  const queues = new Map<number, Promise<void>>();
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
  function rowOf({ db }: Factory, item: number): Row {
    const found = db
      .query<Omit<Row, "labels" | "target"> & { labels: string; target: string | null }, [number]>(
        "SELECT labels,target,version,seen,since FROM work_item_labels WHERE item=?",
      )
      .get(item);
    if (!found) return { labels: [], target: null, version: 1, seen: 0, since: 0 };
    const target = found.target ? JSON.parse(found.target) : null;
    return { ...found, labels: JSON.parse(found.labels), target };
  }
  function agree({ db }: Factory, item: number, { labels, target, version, seen, since }: Row) {
    db.run("INSERT OR REPLACE INTO work_item_labels VALUES(?,?,?,?,?,?)", [
      item,
      JSON.stringify(labels),
      target && JSON.stringify(target),
      version,
      seen,
      since,
    ]);
  }
  function advance({ items }: Factory, item: WorkItem, steps: WorkItemEvent[]) {
    for (const step of steps) {
      const result = items.apply(item, step, { specRequiredFor: [] });
      if (!("item" in result)) throw Error("rejected" in result ? result.rejected : "Item changed");
      item = result.item;
    }
    return item;
  }
  function finish(
    factory: Factory,
    item: WorkItem,
    pr: string,
    at: number,
    by: AuthenticatedActor,
  ) {
    advance(factory, item, stepsToMerge(item.stage, pr, by));
    agree(factory, item.id, { ...rowOf(factory, item.id), since: at + 1 });
  }

  function follow(
    factory: Factory,
    change: Extract<Change, { kind: "labels" }>,
    by: AuthenticatedActor,
  ) {
    const { number, title, labels, at, touched, reopened, started } = change;
    const issue = issueUrl(factory, number);
    const known = factory.items.find(issue);
    if (!known && !labels.length) return "no item";
    let item = known ?? factory.items.add({ title, kind: kinds[taskType(title)], issue });
    const row = rowOf(factory, item.id);
    if (at < Math.max(row.seen, row.since)) return "older than the last one used";
    const since = Math.max(row.since, started);
    const over = finished(item.stage);
    const starts = started > row.since || (started > 0 && touched);
    if (!starts && (over || (!touched && explained(row, labels)))) return "no new label";
    const restart: WorkItemEvent[] = [];
    if (known && reopened && !over) restart.push({ type: "move", to: "cancelled", by });
    if (over || restart.length) restart.push({ type: "reopen", by });
    item = advance(factory, item, restart);
    item = advance(factory, item, stepsFrom(item, labels, by));
    agree(factory, item.id, { labels, target: null, version: item.version, seen: at, since });
    return "labels followed";
  }
  function cancel(
    factory: Factory,
    { number, at }: Extract<Change, { kind: "cancel" }>,
    by: AuthenticatedActor,
  ) {
    const item = factory.items.find(issueUrl(factory, number));
    if (!item) return "no open item";
    const row = rowOf(factory, item.id);
    if (at < Math.max(row.seen, row.since)) return "older than the last one used";
    if (item.stage === "cancelled") return "no open item";
    const reopen: WorkItemEvent[] = item.stage === "done" ? [{ type: "reopen", by }] : [];
    advance(factory, item, [...reopen, { type: "move", to: "cancelled", by }]);
    agree(factory, item.id, { ...row, seen: at, since: at - 1 });
    return "cancelled";
  }
  function apply(factory: Factory, change: Change, by: AuthenticatedActor) {
    if (change.kind === "none") return change.reason;
    if (change.kind === "labels") return follow(factory, change, by);
    if (change.kind === "cancel") return cancel(factory, change, by);
    for (const number of change.issues) {
      const item = factory.items.find(issueUrl(factory, number));
      if (!item || finished(item.stage) || rowOf(factory, item.id).since > change.at) continue;
      finish(factory, item, change.pr, change.at, by);
    }
    return "merged";
  }
  function tied(factory: Factory, change: Change) {
    if (change.kind !== "labels" && change.kind !== "cancel") return;
    const item = factory.items.find(issueUrl(factory, change.number));
    if (item && rowOf(factory, item.id).seen === change.at) return change.number;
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
      log("webhook.github", { delivery: id, event, action, result, reason });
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
    const by: AuthenticatedActor = {
      kind: payload.sender?.type === "User" ? "human" : "agent",
      name: payload.sender?.login ?? "github",
    };
    if (board.readOnly(factory.id, [factory.repo, payload.repository!.full_name]))
      return reject(202, "read-only repository");
    const accept = db.transaction(() => {
      const seen = db.query("SELECT 1 FROM deliveries WHERE id=? AND result='accepted'");
      if (seen.get(delivery.id)) {
        store(db, delivery, "duplicate", "accepted before");
        return ["duplicate", "accepted before"] as const;
      }
      const change = changeFrom(delivery.event, payload, board.login());
      const unsettled = tied(factory, change);
      const reason = apply(factory, change, by);
      store(db, delivery, "accepted", reason, text);
      return ["accepted", reason, unsettled] as const;
    });
    try {
      const [result, reason, unsettled] = accept.immediate();
      if (unsettled)
        void enqueue(factory, unsettled, async () =>
          sync(factory, await connect(factory), unsettled),
        );
      return answer(202, result, reason);
    } catch (error) {
      return reject(500, ("could not be applied: " + error).slice(0, 300));
    }
  }

  function settle(factory: Factory, issue: Issue, at: number, pulls?: MergedPull[]) {
    const { number, title, state, stateReason } = issue;
    const started = startOf(issue, board.login()?.replace("[bot]", ""));
    if (state === "OPEN") {
      const labels = onlyFactory(issue.labels.nodes);
      const read = { number, title, labels, at, touched: false, reopened: false, started };
      follow(factory, { kind: "labels", ...read }, reconciler);
    } else if (stateReason === "NOT_PLANNED" || stateReason === "DUPLICATE")
      cancel(factory, { kind: "cancel", number, at }, reconciler);
    const item = factory.items.find(issueUrl(factory, number));
    if (!pulls || !item || finished(item.stage)) return;
    const since = Math.max(started, rowOf(factory, item.id).since);
    const merged = mergedBy(issue, pulls, board.installed(factory.id) ?? factory.repo, since);
    if (merged) finish(factory, item, merged.url, merged.at, reconciler);
    else if (state !== "OPEN")
      advance(factory, item, [{ type: "move", to: "cancelled", by: reconciler }]);
    agree(factory, item.id, { ...rowOf(factory, item.id), seen: at });
  }
  async function repair(
    factory: Factory,
    connection: Connection,
    issue: Issue,
    pulls?: MergedPull[],
  ) {
    const { number } = issue;
    const url = issueUrl(factory, number);
    const at = Date.parse(issue.updatedAt);
    const old = factory.items.find(url);
    if (old && at < rowOf(factory, old.id).seen) return true;
    factory.db.transaction(() => settle(factory, issue, at, pulls)).immediate();
    const item = factory.items.find(url);
    if (!item) return;
    const row = rowOf(factory, item.id);
    if (row.version === item.version || !writable(factory.id)) return;
    const labels = onlyFactory(issue.labels.nodes);
    const wanted = labelsFor(item, labels);
    const added = wanted.filter((name) => !labels.includes(name));
    const removed = labels.filter((name) => !wanted.includes(name));
    if (added.length || removed.length) {
      const pending = { ...row, labels, target: wanted, seen: at };
      agree(factory, item.id, pending);
      const path = "/issues/" + number + "/labels";
      const calls = removed.map((name) => () => connection.write("DELETE", path + "/" + name));
      if (added.length) calls.unshift(() => connection.write("POST", path, { labels: added }));
      for (const call of calls) {
        await call();
        if (!Bun.deepEquals(rowOf(factory, item.id), pending)) return;
      }
      log("labels.sync", { item: item.id, added, removed });
    }
    const { version } = item;
    agree(factory, item.id, { ...row, labels: wanted, target: null, version, seen: at });
  }
  async function sync(
    factory: Factory,
    connection: Connection,
    number: number,
    pulls?: MergedPull[],
  ) {
    for (let reads = 0; reads < maxReads; reads++) {
      const { issue } = await connection.read(oneIssue, { number });
      if (!(await repair(factory, connection, issue, pulls))) return;
    }
    throw Error("GitHub answers with an older issue than its webhook");
  }
  const connect = ({ id }: Factory) => board.connect(id, writable(id) ? "write" : "read");
  function numberOf(factory: Factory, { issue }: Pick<WorkItem, "issue">) {
    const base = issueUrl(factory, "");
    if (issue?.toLowerCase().startsWith(base.toLowerCase()))
      return Number(issue.slice(base.length)) || undefined;
  }

  async function guarded(factory: Factory, issue: number | undefined, job: () => Promise<unknown>) {
    try {
      await job();
    } catch (error) {
      log("labels.sync", { factory: factory.id, issue, error: String(error) });
    }
  }
  function enqueue(factory: Factory, issue: number | undefined, job: () => Promise<void>) {
    const next = (queues.get(factory.id) ?? Promise.resolve()).then(() =>
      guarded(factory, issue, job),
    );
    queues.set(factory.id, next);
    return next;
  }
  async function reconcile(factory: Factory) {
    const { id, db, items } = factory;
    const connection = await connect(factory);
    const listed: Issue[] = [];
    let after: string | null = null;
    do {
      const { issues }: { issues: Page } = await connection.read(openIssues, { after });
      listed.push(...issues.nodes);
      after = issues.pageInfo.hasNextPage ? issues.pageInfo.endCursor : null;
    } while (after);
    const { pullRequests } = await connection.read(mergedPulls, {});
    const pulls: MergedPull[] = pullRequests.nodes;
    for (const issue of listed)
      await guarded(factory, issue.number, () => repair(factory, connection, issue, pulls));
    const unwritten = db.query<Pick<WorkItem, "issue">, []>(
      "SELECT issue FROM work_items JOIN work_item_labels l ON item=id WHERE stage IN ('done','cancelled') AND l.version!=work_items.version",
    );
    const rest = [...items.open(), ...(writable(id) ? unwritten.all() : [])]
      .map((item) => numberOf(factory, item))
      .filter((number) => number && !listed.some((issue) => issue.number === number));
    for (const number of rest)
      await guarded(factory, number, () => sync(factory, connection, number!, pulls));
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
      factory.db.run(
        "CREATE TABLE IF NOT EXISTS work_item_labels(item INTEGER PRIMARY KEY,labels TEXT,target TEXT,version INTEGER,seen INTEGER,since INTEGER)",
      );
      factories.set(factory.id, factory);
    },
    moved(id: number, itemId: number) {
      const factory = factories.get(id);
      const item = factory?.items.get(itemId);
      const number = factory && item && numberOf(factory, item);
      if (!number || !writable(id)) return;
      return enqueue(factory, number, async () => {
        if (factory.items.get(itemId)?.version === rowOf(factory, itemId).version) return;
        await sync(factory, await board.connect(id, "write"), number);
      });
    },
    async tick() {
      const all = [...factories.values()];
      hourly("prune", () => {
        const oldest = new Date(Date.now() - keptDays * 24 * hour).toISOString();
        for (const db of [main, ...all.map((factory) => factory.db)])
          db.run("DELETE FROM deliveries WHERE at<?", [oldest]);
      });
      if (all.some(({ id }) => !board.installed(id))) await hourly("refresh", discover);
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
