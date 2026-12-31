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
type Agreement = { labels: string[]; version: number; seen: number; merged: number };
type Pull = {
  url: string;
  merged: boolean;
  headRefName: string;
  body: string;
  repository: { nameWithOwner: string };
};
type Issue = {
  number: number;
  title: string;
  state: string;
  stateReason: string | null;
  updatedAt: string;
  labels: { nodes: { name: string }[] };
  closedByPullRequestsReferences?: { nodes: Pull[] };
  timelineItems?: { nodes: { source: Partial<Pull> | null }[] };
};
type Page = { nodes: Issue[]; pageInfo: { hasNextPage: boolean; endCursor: string } };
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
const keptDays = 30;
const hour = 3600000;
const readAfterEvents = 500;
const reconciler: AuthenticatedActor = { kind: "system", name: "github reconcile" };

const fields = "number title state stateReason updatedAt labels(first:100){nodes{name}}";
const openIssues = `query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){
  databaseId
  issues(first:100,after:$after,states:OPEN,labels:${JSON.stringify(factoryLabels)},orderBy:{field:CREATED_AT,direction:ASC}){
    pageInfo{hasNextPage endCursor} nodes{${fields}}
  }
}}`;
const oneIssue = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){
  databaseId
  issue(number:$number){
    ${fields}
    closedByPullRequestsReferences(first:50,includeClosedPrs:true){nodes{...pull}}
    timelineItems(last:100,itemTypes:[CROSS_REFERENCED_EVENT]){nodes{...on CrossReferencedEvent{source{...pull}}}}
  }
}}
fragment pull on PullRequest{url merged headRefName body repository{nameWithOwner}}`;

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
function mergedBy(issue: Issue, repo: string) {
  if (issue.stateReason === "NOT_PLANNED" || issue.stateReason === "DUPLICATE") return;
  const names = (pull: Partial<Pull> | null): pull is Pull =>
    pull?.repository?.nameWithOwner.toLowerCase() === repo.toLowerCase() &&
    issuesNamed(pull.headRefName!, pull.body!, repo).includes(issue.number);
  return [
    ...(issue.timelineItems?.nodes.map((node) => node.source).filter(names) ?? []),
    ...(issue.closedByPullRequestsReferences?.nodes ?? []),
  ].findLast((pull) => pull.merged)?.url;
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
  function agreement({ db }: Factory, item: number): Agreement {
    const row = db
      .query<Omit<Agreement, "labels"> & { labels: string }, [number]>(
        "SELECT labels,version,seen,merged FROM work_item_labels WHERE item=?",
      )
      .get(item);
    if (!row) return { labels: [], version: 1, seen: 0, merged: 0 };
    return { ...row, labels: JSON.parse(row.labels) };
  }
  function agree({ db }: Factory, item: number, { labels, version, seen, merged }: Agreement) {
    db.run("INSERT OR REPLACE INTO work_item_labels VALUES(?,?,?,?,?)", [
      item,
      JSON.stringify(labels),
      version,
      seen,
      merged,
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

  function halfWritten({ id }: Factory, item: WorkItem, agreed: Agreement, labels: string[]) {
    const wanted = labelsFor(item, labels);
    return (
      writable(id) &&
      item.version !== agreed.version &&
      wanted.every((name) => labels.includes(name)) &&
      labels.every((name) => wanted.includes(name) || agreed.labels.includes(name))
    );
  }
  function follow(
    factory: Factory,
    { number, title, labels, at, added, reopened }: Extract<Change, { kind: "labels" }>,
    by: AuthenticatedActor,
  ) {
    const issue = issueUrl(factory, number);
    let item = factory.items.find(issue);
    if (!item && !labels.length) return "no item";
    item ??= factory.items.add({ title, kind: kinds[taskType(title)], issue });
    const agreed = agreement(factory, item.id);
    if (at < Math.max(agreed.seen, agreed.merged)) return "older than the last one used";
    const fresh = labels.filter((name) => name === added || !agreed.labels.includes(name));
    const { version } = item;
    const over = finished(item.stage);
    const same = !fresh.length && (over ? !reopened : labels.length === agreed.labels.length);
    if (same || (!over && halfWritten(factory, item, agreed, labels))) {
      agree(factory, item.id, { ...agreed, seen: at });
      return same ? "no new label" : "a label write is under way";
    }
    if (over) item = advance(factory, item, [{ type: "reopen", by }]);
    item = advance(factory, item, stepsFrom(item, labels, by));
    agree(factory, item.id, {
      ...agreed,
      labels,
      version: item.version === version ? agreed.version : item.version,
      seen: at,
    });
    return "labels followed";
  }
  function apply(factory: Factory, change: Change, by: AuthenticatedActor) {
    if (change.kind === "none") return change.reason;
    if (change.kind === "labels") return follow(factory, change, by);
    if (change.kind === "merge") {
      for (const number of change.issues) {
        const item = factory.items.find(issueUrl(factory, number));
        if (!item || finished(item.stage)) continue;
        advance(factory, item, stepsToMerge(item.stage, change.pr, by));
        agree(factory, item.id, { ...agreement(factory, item.id), merged: change.at });
      }
      return "merged";
    }
    const item = factory.items.find(issueUrl(factory, change.number));
    if (!item || finished(item.stage)) return "no open item";
    const agreed = agreement(factory, item.id);
    if (change.at < agreed.seen) return "older than the last one used";
    advance(factory, item, [{ type: "move", to: "cancelled", by }]);
    agree(factory, item.id, { ...agreed, seen: change.at });
    return "cancelled";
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
    const accept = db.transaction(() => {
      const seen = db.query("SELECT 1 FROM deliveries WHERE id=? AND result='accepted'");
      if (seen.get(delivery.id)) {
        store(db, delivery, "duplicate", "accepted before");
        return ["duplicate", "accepted before"] as const;
      }
      const reason = apply(factory, changeFrom(delivery.event, payload, board.login()), by);
      store(db, delivery, "accepted", reason, text);
      return ["accepted", reason] as const;
    });
    try {
      const [result, reason] = accept.immediate();
      return answer(202, result, reason);
    } catch (error) {
      return reject(500, ("could not be applied: " + error).slice(0, 300));
    }
  }

  function settle(factory: Factory, issue: Issue, at: number) {
    const { number, title, state } = issue;
    if (state === "OPEN") {
      const labels = onlyFactory(issue.labels.nodes);
      return follow(factory, { kind: "labels", number, title, labels, at }, reconciler);
    }
    const item = factory.items.find(issueUrl(factory, number));
    if (!item || finished(item.stage)) return;
    const pr = mergedBy(issue, board.installed(factory.id) ?? factory.repo);
    advance(
      factory,
      item,
      pr
        ? stepsToMerge(item.stage, pr, reconciler)
        : [{ type: "move", to: "cancelled", by: reconciler }],
    );
    agree(factory, item.id, { ...agreement(factory, item.id), seen: at });
  }
  async function repair(factory: Factory, connection: Connection, issue: Issue) {
    const { number } = issue;
    const url = issueUrl(factory, number);
    const at = Date.parse(issue.updatedAt) + readAfterEvents;
    const old = factory.items.find(url);
    if (old && at < agreement(factory, old.id).seen) return;
    factory.db.transaction(() => settle(factory, issue, at)).immediate();
    const item = factory.items.find(url);
    if (!item) return;
    const agreed = agreement(factory, item.id);
    if (agreed.version === item.version) return;
    const labels = onlyFactory(issue.labels.nodes);
    const wanted = labelsFor(item, labels);
    const added = wanted.filter((name) => !labels.includes(name));
    const removed = labels.filter((name) => !wanted.includes(name));
    const read = { ...agreed, labels, seen: at };
    if (added.length || removed.length) {
      if (!writable(factory.id)) return;
      agree(factory, item.id, read);
      const path = "/issues/" + number + "/labels";
      if (added.length) await connection.write("POST", path, { labels: added });
      for (const name of removed) await connection.write("DELETE", path + "/" + name);
      log("labels.sync", { item: item.id, added, removed });
      if (!Bun.deepEquals(agreement(factory, item.id), read)) return;
    }
    agree(factory, item.id, { ...read, labels: wanted, version: item.version });
  }
  async function repairOne(factory: Factory, connection: Connection, number: number) {
    const { issue } = await connection.read(oneIssue, { number });
    await repair(factory, connection, issue);
  }
  function numberOf(factory: Factory, { issue }: Pick<WorkItem, "issue">) {
    const base = issueUrl(factory, "");
    if (issue?.toLowerCase().startsWith(base.toLowerCase()))
      return Number(issue.slice(base.length)) || undefined;
  }

  async function guarded(factory: Factory, issue: number | undefined, job: () => Promise<void>) {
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
    const connection = await board.connect(id, writable(id) ? "write" : "read");
    const listed: Issue[] = [];
    let after: string | null = null;
    do {
      const { issues }: { issues: Page } = await connection.read(openIssues, { after });
      listed.push(...issues.nodes);
      after = issues.pageInfo.hasNextPage ? issues.pageInfo.endCursor : null;
    } while (after);
    for (const issue of listed)
      await guarded(factory, issue.number, () => repair(factory, connection, issue));
    const unwritten = db.query<Pick<WorkItem, "issue">, []>(
      "SELECT issue FROM work_items JOIN work_item_labels l ON item=id WHERE stage IN ('done','cancelled') AND l.version!=work_items.version",
    );
    const rest = [...items.open(), ...(writable(id) ? unwritten.all() : [])]
      .map((item) => numberOf(factory, item))
      .filter((number) => number && !listed.some((issue) => issue.number === number));
    for (const number of rest)
      await guarded(factory, number, () => repairOne(factory, connection, number!));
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
        "CREATE TABLE IF NOT EXISTS work_item_labels(item INTEGER PRIMARY KEY,labels TEXT,version INTEGER,seen INTEGER,merged INTEGER)",
      );
      factories.set(factory.id, factory);
    },
    moved(id: number, itemId: number) {
      const factory = factories.get(id);
      const item = factory?.items.get(itemId);
      const number = factory && item && numberOf(factory, item);
      if (!number || !writable(id)) return;
      return enqueue(factory, number, async () => {
        if (factory.items.get(itemId)?.version === agreement(factory, itemId).version) return;
        await repairOne(factory, await board.connect(id, "write"), number);
      });
    },
    tick() {
      const all = [...factories.values()];
      hourly("prune", () => {
        const oldest = new Date(Date.now() - keptDays * 24 * hour).toISOString();
        for (const db of [main, ...all.map((factory) => factory.db)])
          db.run("DELETE FROM deliveries WHERE at<?", [oldest]);
      });
      const ready = all.filter(({ id }) => board.installed(id));
      if (!ready.length && board.login()) hourly("connect", board.refresh);
      return Promise.all(
        ready.map((factory) =>
          hourly("reconcile " + factory.id, () =>
            enqueue(factory, undefined, () => reconcile(factory)),
          ),
        ),
      );
    },
  };
}
