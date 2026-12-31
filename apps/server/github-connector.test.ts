import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkItem } from "../../packages/protocol";
import { githubConnector } from "./github-connector";
import { projects } from "./projects";
import { start } from "./server";
import type { AuthenticatedActor, WorkItemEvent } from "./work-item";
import { workItems } from "./work-item-store";

const secret = "made-up secret";
const hook = "https://hooks.example/webhooks/github";
const shop = { id: 77, full_name: "orchard/shop" };
const app = { login: "pluribus-factory[bot]", type: "Bot" };
const foreman: AuthenticatedActor = { kind: "agent", name: "foreman" };
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const morning = Date.parse("2026-12-31T10:00:00Z");
const clock = (seconds: number) => new Date(morning + seconds * 1000).toISOString();

let undo: (() => void)[];
let logs: string[];
const repositories: Record<string, number> = {
  "orchard/shop": 77,
  "orchard/main": 1,
  "orchard/barn": 88,
};
beforeEach(() => {
  logs = [];
  const line = spyOn(console, "log").mockImplementation((text) => void logs.push(text));
  const spawn = spyOn(Bun, "spawn").mockImplementation(((command: string[]) => {
    const repo = command.join(" ").match(/^gh api repos\/(\S+) /)?.[1];
    if (!repo) throw Error("Only repository lookups run in these tests");
    const found = JSON.stringify([repositories[repo], repo]);
    return { stdout: found, exited: Promise.resolve(0) };
  }) as never);
  undo = [() => line.mockRestore(), () => spawn.mockRestore()];
});
afterEach(async () => {
  for (const step of undo) await step();
});
function env(settings: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(settings)) {
    const old = process.env[name];
    undo.unshift(() => (old === undefined ? delete process.env[name] : (process.env[name] = old)));
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

function serve(db = new Database()) {
  db.run("PRAGMA synchronous=OFF");
  db.run(
    "CREATE TABLE IF NOT EXISTS factories(id INTEGER PRIMARY KEY, name TEXT, repo TEXT UNIQUE COLLATE NOCASE)",
  );
  db.run("INSERT OR IGNORE INTO factories VALUES(?,'Shop',?)", [shop.id, shop.full_name]);
  const { server, publish, refreshFactories } = start(db, 0);
  const stop = () => server.stop(true);
  undo.unshift(stop);
  const url = server.url.origin + "/webhooks/github";
  const send = (init: RequestInit) => fetch(url, init);
  return { db, stop, port: server.port!, send, publish, refreshFactories };
}
type Send = (init: RequestInit) => Promise<Response>;
const sign = (body: string, key = secret) =>
  "sha256=" + createHmac("sha256", key).update(body).digest("hex");
function deliver(send: Send, id: string, payload: object, event = "issues", headers = {}) {
  const body = JSON.stringify(payload);
  return send({
    method: "POST",
    body,
    headers: {
      "X-GitHub-Delivery": id,
      "X-GitHub-Event": event,
      "X-Hub-Signature-256": sign(body),
      ...headers,
    },
  });
}
type Changes = { at?: number; state?: string; reason?: string; sender?: object; number?: number };
const issueEvent = (
  action: string,
  labels: string[],
  label?: string,
  { at = 0, state = "open", reason, sender, number = 5 }: Changes = {},
) => ({
  action,
  label: label && { name: label },
  issue: {
    number,
    title: "Fix totals",
    state,
    state_reason: reason ?? null,
    updated_at: clock(at),
    labels: labels.map((name) => ({ name })),
  },
  repository: shop,
  sender: sender ?? { login: "sam", type: "User" },
});
const queued = issueEvent("labeled", ["ready-for-agent"], "ready-for-agent");
const deliveries = (db: Database) =>
  db.query("SELECT id,event,action,repository,result,reason,payload FROM deliveries").all();

test("a person's ready-for-agent moves a new item to ready, and the same delivery after a restart changes nothing", async () => {
  env({ GITHUB_WEBHOOK_URL: hook, GITHUB_WEBHOOK_SECRET: secret });
  const dir = mkdtempSync(join(tmpdir(), "github-connector-"));
  undo.push(() => rmSync(dir, { recursive: true }));
  const rows = (query: string) => {
    const db = new Database(join(dir, "factory.sqlite." + shop.id), { create: false });
    const found = db.query(query).all();
    db.close();
    return found;
  };
  const first = serve(new Database(join(dir, "factory.sqlite")));
  expect((await deliver(first.send, "one", queued)).status).toBe(202);
  await first.stop();
  const items = rows("SELECT * FROM work_items");
  expect(items).toMatchObject([
    { title: "Fix totals", kind: "fix", stage: "ready", version: 2, waitingOnYou: 0 },
  ]);
  const events = rows("SELECT * FROM work_item_events");
  expect(events).toMatchObject([
    { event: "move", fromStage: "inbox", toStage: "ready", actor: "human", name: "sam" },
  ]);

  const second = serve(new Database(join(dir, "factory.sqlite")));
  expect((await deliver(second.send, "one", queued)).status).toBe(202);
  await second.stop();
  expect(rows("SELECT * FROM work_items")).toEqual(items);
  expect(rows("SELECT * FROM work_item_events")).toEqual(events);
  expect(rows("SELECT result, payload IS NOT NULL kept FROM deliveries")).toEqual([
    { result: "accepted", kept: 1 },
    { result: "duplicate", kept: 0 },
  ]);
}, 60000);

test("an unsigned, badly signed or changed delivery gets 401 and leaves only its metadata", async () => {
  env({ GITHUB_WEBHOOK_URL: hook, GITHUB_WEBHOOK_SECRET: secret });
  const { db, send } = serve();
  const body = JSON.stringify(queued);
  const good = sign(body);
  const unsigned = { "X-GitHub-Delivery": "one", "X-GitHub-Event": "issues" };
  for (const [signature, sent] of [
    [undefined, body],
    ["", body],
    [sign(body, "other"), body],
    [sign(body, ""), body],
    [good.slice(0, -2), body],
    [good.slice(7), body],
    [good, body + " "],
  ]) {
    const headers = new Headers(unsigned);
    if (signature !== undefined) headers.set("X-Hub-Signature-256", signature);
    const response = await send({ method: "POST", body: sent, headers });
    expect([signature, response.status]).toEqual([signature, 401]);
  }
  expect(deliveries(db)).toEqual(
    Array(7).fill({
      id: "one",
      event: "issues",
      action: null,
      repository: null,
      result: "rejected",
      reason: "bad signature",
      payload: null,
    }),
  );
  expect((await deliver(send, "one", queued)).status).toBe(202);
  expect(logs.map((line) => JSON.parse(line)).at(-1)).toMatchObject({
    log: "webhook.github",
    delivery: "one",
    event: "issues",
    action: "labeled",
    result: "accepted",
    reason: "labels followed",
  });
  for (const line of logs)
    for (const text of [secret, "Fix totals"]) expect(line).not.toContain(text);
});

test("without any secret every delivery gets 401, and without the setting there is no route", async () => {
  env({ GITHUB_WEBHOOK_URL: hook, GITHUB_WEBHOOK_SECRET: undefined });
  const open = serve();
  const empty = { "X-Hub-Signature-256": sign(JSON.stringify(queued), "") };
  expect((await deliver(open.send, "one", queued, "issues", empty)).status).toBe(401);
  expect((await open.send({ method: "GET" })).status).toBe(404);
  env({ GITHUB_WEBHOOK_URL: undefined, GITHUB_WEBHOOK_SECRET: secret });
  expect((await deliver(serve().send, "one", queued)).status).toBe(404);
  for (const [url, repos] of [
    ["http://hooks.example", ""],
    [hook, "orchard/shop,https://github.com/orchard/main"],
  ]) {
    env({ GITHUB_WEBHOOK_URL: url, GITHUB_LABEL_REPOS: repos });
    expect(() => serve()).toThrow("Expected GITHUB_");
  }
});

test("256 KB passes and one byte more gets 413, with or without its length", async () => {
  env({ GITHUB_WEBHOOK_URL: hook, GITHUB_WEBHOOK_SECRET: secret });
  const { db, port, send } = serve();
  const limit = 256 * 1024;
  const body = JSON.stringify(queued).padEnd(limit);
  const headers = (text: string) => ({
    "X-GitHub-Delivery": "size " + text.length,
    "X-GitHub-Event": "issues",
    "X-Hub-Signature-256": sign(text),
  });
  const stream = (text: string) =>
    new ReadableStream({
      start(controller) {
        for (let i = 0; i < text.length; i += 65536)
          controller.enqueue(new TextEncoder().encode(text.slice(i, i + 65536)));
        controller.close();
      },
    });
  const post = async (text: string, sent: BodyInit) =>
    (await send({ method: "POST", body: sent, headers: headers(text) })).status;
  expect(await post(body, body)).toBe(202);
  expect(await post(body, stream(body))).toBe(202);
  expect(await post(body + " ", body + " ")).toBe(413);
  expect(await post(body + " ", stream(body + " "))).toBe(413);

  const unfinished = (length: string, part: string) =>
    new Promise<string>((resolve) => {
      const socket = connect(port, "127.0.0.1", () =>
        socket.write("POST /webhooks/github HTTP/1.1\r\nHost: x\r\n" + length + "\r\n\r\n" + part),
      );
      socket.once("data", (data) => {
        resolve(String(data).split("\r\n")[0]!);
        socket.destroy();
      });
    });
  const chunk = (limit + 1).toString(16) + "\r\n" + body + " \r\n";
  expect(await unfinished("Transfer-Encoding: chunked", chunk)).toContain("413");
  expect(await unfinished("Content-Length: " + (limit + 1), "")).toContain("413");
  const reasons = deliveries(db).map((row) => (row as { reason: string }).reason);
  expect(reasons).toEqual(Array(4).fill("over 256 KB"));
});

type Issue = {
  title: string;
  state: string;
  stateReason: string | null;
  labels: string[];
  updated: number;
  pulls: Pull[];
  events: { at: number; by: string | null; label?: string }[];
};
type Pull = {
  merged: boolean;
  at?: number;
  body?: string;
  branch?: string;
  repo?: string;
  linked?: boolean;
};
const barn = { id: 88, full_name: "orchard/barn" };
const stamp = (seconds: number) => clock(seconds).replace(".000", "");
function withApp() {
  const db = new Database();
  db.run("CREATE TABLE github_app(id INTEGER PRIMARY KEY,settings TEXT)");
  db.run("INSERT INTO github_app VALUES(1,?)", [
    JSON.stringify({ appId: 3, privateKey, slug: "pluribus-factory", webhookSecret: secret }),
  ]);
  return db;
}
function fakeGithub() {
  const issues = new Map<number, Issue>();
  const calls: string[] = [];
  const failing = new Set<string>();
  let granted: Record<string, string> = {};
  let seconds = 100;
  let onWrite = async (_number: number, _action: string, _label: string) => {};
  let onRead = async () => {};
  const installations = [{ id: 9, repositories: [shop] }];
  const pull = (p: Pull, i: number) => ({
    url: "https://github.com/orchard/shop/pull/" + (i + 1),
    mergedAt: p.merged ? stamp(p.at ?? 50) : null,
    headRefName: p.branch ?? "tidy",
    body: p.body ?? "",
  });
  const node = ([number, issue]: [number, Issue]) => {
    const pulls = granted.pull_requests ? issue.pulls : [];
    return {
      number,
      title: issue.title,
      state: issue.state,
      stateReason: issue.stateReason,
      updatedAt: stamp(issue.updated),
      labels: { nodes: issue.labels.map((name) => ({ name })) },
      closedByPullRequestsReferences: { nodes: pulls.map(pull).filter((_, i) => pulls[i]!.linked) },
      timelineItems: {
        nodes: issue.events.map(({ at, by, label }) => ({
          createdAt: stamp(at),
          actor: by ? { login: by } : null,
          label: label ? { name: label } : undefined,
        })),
      },
    };
  };
  function query(body: Record<string, any>) {
    const { owner, name, number, after } = body.variables;
    const merged = body.query.includes("pullRequests(");
    calls.push(number ? "read " + number : merged ? "merged" : "page " + (after ?? 0));
    const errors = failing.has("read " + number) ? [{ type: "NOT_FOUND" }] : undefined;
    const databaseId = failing.has("same repository") ? 78 : repositories[owner + "/" + name];
    if (number) {
      const issue = node([number, issues.get(number)!]);
      return { data: { repository: { databaseId, issue } }, errors };
    }
    if (merged) {
      const nodes = [...issues.values()].flatMap((issue) =>
        issue.pulls
          .map(pull)
          .filter(
            (p, i) => p.mergedAt && (issue.pulls[i]!.repo ?? "orchard/shop") === "orchard/shop",
          ),
      );
      return { data: { repository: { databaseId, pullRequests: { nodes } } } };
    }
    const from = Number(after ?? 0);
    const open = [...issues].filter(
      ([, issue]) =>
        issue.state === "OPEN" && issue.labels.some((name) => /agent|wait|info|human/.test(name)),
    );
    const pageInfo = { hasNextPage: open.length > from + 100, endCursor: String(from + 100) };
    const page = { nodes: open.slice(from, from + 100).map(node), pageInfo };
    return { data: { repository: { databaseId, issues: page } } };
  }
  async function answer(path: string, method: string, body: Record<string, any>, token: string) {
    if (path.startsWith("/app/installations?")) {
      if (failing.has("installations")) return;
      const permissions = { issues: "write" };
      return installations.map(({ id }) => ({ id, account: { login: "orchard" }, permissions }));
    }
    const [, installation] = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/) ?? [];
    if (installation) {
      if (body.permissions) granted = body.permissions;
      return { token: "made-up token " + installation };
    }
    if (path.startsWith("/installation/repositories")) {
      const own = installations.find(({ id }) => token.endsWith(" " + id))!.repositories;
      return { repositories: own.map((r) => ({ ...r, has_issues: true, archived: false })) };
    }
    if (path === "/graphql") {
      const found = query(body);
      await onRead();
      return found;
    }
    const [, number, name] =
      path.match(/^\/repos\/orchard\/shop\/issues\/(\d+)\/labels(?:\/(.+))?$/) ?? [];
    const issue = issues.get(Number(number));
    if (!issue || granted.issues !== "write") throw Error("Unexpected " + method + " " + path);
    const call = method === "POST" ? "add " + body.labels : "remove " + name;
    if (failing.has(call)) return;
    calls.push(call);
    issue.updated = seconds++;
    if (method === "POST")
      for (const label of body.labels) {
        issue.labels.push(label);
        issue.events.push({ at: issue.updated, by: "pluribus-factory", label });
        await onWrite(Number(number), "labeled", label);
      }
    else {
      issue.labels = issue.labels.filter((label) => label !== name);
      await onWrite(Number(number), "unlabeled", name!);
    }
    return issue.labels.map((label) => ({ name: label }));
  }
  const real = globalThis.fetch;
  const fetched = spyOn(globalThis, "fetch").mockImplementation((async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "127.0.0.1") return real(request);
    if (url.origin !== "https://api.github.com") throw Error("Unexpected request to " + url);
    const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};
    const token = request.headers.get("authorization") ?? "";
    const result = await answer(url.pathname + url.search, request.method, body, token);
    return Response.json(result ?? {}, { status: result ? 200 : 502 });
  }) as typeof fetch);
  undo.unshift(() => fetched.mockRestore());
  return {
    issues,
    calls,
    failing,
    installations,
    set onWrite(run: typeof onWrite) {
      onWrite = run;
    },
    set onRead(run: typeof onRead) {
      onRead = run;
    },
    issue(number: number, labels: string[], changes: Partial<Issue> = {}) {
      const base = { title: "Fix totals", state: "OPEN", stateReason: null, updated: 0, pulls: [] };
      issues.set(number, { ...base, events: [], labels, ...changes });
    },
    person(number: number, change: Partial<Issue>, at = seconds++) {
      const issue = issues.get(number)!;
      const by = "sam";
      if (change.state === "OPEN" && issue.state === "CLOSED") issue.events.push({ at, by });
      for (const label of change.labels ?? [])
        if (!issue.labels.includes(label)) issue.events.push({ at, by, label });
      Object.assign(issue, change, { updated: at });
    },
  };
}
function setup({ labelRepos = "orchard/shop", old }: { labelRepos?: string; old?: Database } = {}) {
  const github = fakeGithub();
  const main = withApp();
  const board = projects(main, undefined);
  const settings = { GITHUB_WEBHOOK_URL: hook, GITHUB_LABEL_REPOS: labelRepos };
  const connector = githubConnector(main, board, { ...process.env, ...settings });
  const db = old ?? new Database();
  let work: unknown;
  const items = workItems(db, (item) => (work = connector.moved(shop.id, item.id) ?? work));
  connector.attach({ id: shop.id, repo: shop.full_name, db, items });
  let id = 0;
  const hub = Object.assign(github, {
    main,
    db,
    board,
    items,
    connector,
    send: (init: RequestInit) => connector.receive(new Request(hook, init)),
    async ready(protect = ["orchard/main"]) {
      board.protect(protect);
      await board.refresh();
      return hub;
    },
    async done() {
      let seen: unknown;
      do {
        await Bun.sleep(0);
        await (seen = work);
      } while (seen !== work);
    },
    async until(check: () => boolean) {
      for (let i = 0; i < 500 && !check(); i++) await Bun.sleep(2);
    },
    async reconcile() {
      setSystemTime(Date.now() + 3600001);
      undo.push(() => setSystemTime());
      await connector.tick();
      await hub.done();
    },
    async event(payload: object, event = "issues") {
      const { status } = await deliver(hub.send, "delivery " + id++, payload, event);
      expect(status).toBe(202);
      await hub.done();
    },
    add(number: number, ...steps: (WorkItem["stage"] | "wait")[]) {
      const issue = "https://github.com/orchard/shop/issues/" + number;
      return hub.move(items.add({ title: "Fix totals", kind: "fix", issue }).id, ...steps);
    },
    move(id: number, ...steps: (WorkItem["stage"] | "wait" | "resume")[]) {
      for (const step of steps) {
        const event: WorkItemEvent =
          step === "wait" || step === "resume"
            ? { type: step, by: foreman }
            : { type: "move", to: step, by: foreman };
        const result = items.apply(items.get(id)!, event, { specRequiredFor: [] });
        if (!("item" in result)) throw Error(JSON.stringify(result));
      }
      return id;
    },
    state(number = 5) {
      const item = items.find("https://github.com/orchard/shop/issues/" + number);
      return item && (item.waitingOnYou ? item.stage + ", waiting" : item.stage);
    },
    history: () =>
      db.query("SELECT * FROM work_item_events ORDER BY id").all() as Record<string, unknown>[],
  });
  return hub;
}
const writes = (calls: string[]) => calls.filter((call) => /^(add|remove)/.test(call));

test("a forged delivery that used an id first, and a repository without a factory, block nothing", async () => {
  const hub = await setup().ready();
  const { send } = hub;
  const forged = { "X-Hub-Signature-256": sign("{}") };
  expect((await deliver(send, "one", queued, "issues", forged)).status).toBe(401);
  const elsewhere = { ...queued, repository: { id: 78, full_name: "orchard/shop" } };
  expect((await deliver(send, "one", elsewhere)).status).toBe(202);
  expect(hub.items.open()).toEqual([]);
  expect((await deliver(send, "one", queued)).status).toBe(202);
  expect(hub.state()).toBe("ready");
  expect(deliveries(hub.main)).toMatchObject([
    { reason: "bad signature", action: null, repository: null, payload: null },
    {
      reason: "no factory for this repository",
      action: "labeled",
      repository: "orchard/shop",
      payload: null,
    },
  ]);
  expect(deliveries(hub.db)).toMatchObject([
    { id: "one", result: "accepted", payload: JSON.stringify(queued) },
  ]);
  expect((await deliver(send, "", queued)).status).toBe(400);
  const headers = { "X-GitHub-Delivery": "two", "X-Hub-Signature-256": sign("{") };
  expect((await send({ method: "POST", body: "{", headers })).status).toBe(400);
  expect(deliveries(hub.main).at(-1)).toMatchObject({ id: "two", reason: "unreadable payload" });
});

test("a delivery is accepted together with its move or not at all, so it can be sent again", async () => {
  const hub = await setup().ready();
  const { send } = hub;
  hub.db.run(
    "CREATE TRIGGER full BEFORE INSERT ON deliveries BEGIN SELECT RAISE(ABORT,'disk full'); END",
  );
  expect((await deliver(send, "one", queued)).status).toBe(500);
  expect(hub.items.open()).toEqual([]);
  expect(hub.history()).toEqual([]);
  hub.db.run("DROP TRIGGER full");
  expect((await deliver(send, "one", queued)).status).toBe(202);
  expect(hub.state()).toBe("ready");
});

test("rejected deliveries stop at the newest 1,000 and the hourly job drops rows after 30 days", async () => {
  const hub = await setup().ready();
  const at = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
  hub.main.transaction(() => {
    for (let i = 0; i < 1000; i++)
      hub.main.run("INSERT INTO deliveries(id,result,at) VALUES(?,'rejected',?)", [
        "old " + i,
        at(1),
      ]);
  })();
  await hub.send({ method: "POST", body: "{}" });
  const range = () => hub.main.query("SELECT COUNT(*) n, MIN(seq) first FROM deliveries").get();
  expect(range()).toEqual({ n: 1000, first: 2 });
  for (const db of [hub.main, hub.db])
    for (const days of [29, 31])
      db.run("INSERT INTO deliveries(id,result,at) VALUES(?,'accepted',?)", [
        "day " + days,
        at(days),
      ]);
  await hub.connector.tick();
  for (const db of [hub.main, hub.db])
    expect(db.query("SELECT id FROM deliveries WHERE result='accepted'").all()).toEqual([
      { id: "day 29" },
    ]);
});

test("an item follows its issue from label to label, close, reopening and merge", async () => {
  const hub = await setup({ labelRepos: "" }).ready();
  const walk = async (payload: object, event?: string) => {
    await hub.event(payload, event);
    return hub.state();
  };
  const labels = (label: string, names: string[], at: number) =>
    walk(issueEvent(names.includes(label) ? "labeled" : "unlabeled", names, label, { at }));
  expect(await walk(issueEvent("labeled", ["bug"], "bug"))).toBeUndefined();
  expect(await walk(issueEvent("reopened", [], undefined))).toBeUndefined();
  expect(await labels("agent-working", ["bug", "agent-working"], 1)).toBe("building");
  expect(hub.history().map((row) => row.toStage)).toEqual(["ready", "building"]);
  expect(await labels("ci-wait", ["agent-working", "ci-wait"], 2)).toBe("ci-wait");
  expect(await labels("needs-info", ["needs-info"], 3)).toBe("ci-wait, waiting");
  expect(await labels("needs-info", [], 4)).toBe("ci-wait, waiting");
  expect(await labels("ready-for-agent", ["ready-for-agent"], 5)).toBe("ready");

  const closed = (reason: string, at: number) =>
    walk(issueEvent("closed", ["ready-for-agent"], undefined, { at, state: "closed", reason }));
  expect(await closed("completed", 6)).toBe("ready");
  expect(await closed("not_planned", 7)).toBe("cancelled");
  const late = { at: 8, state: "closed" };
  const relabeled = issueEvent("labeled", ["ready-for-agent"], "ready-for-agent", late);
  expect(await walk(relabeled)).toBe("cancelled");
  expect(await walk(issueEvent("reopened", [], undefined, { at: 9 }))).toBe("inbox");
  expect(await labels("agent-working", ["agent-working"], 10)).toBe("building");

  const pull = {
    html_url: "https://github.com/orchard/shop/pull/7",
    merged_at: clock(12),
    body: null,
    head: { ref: "issue-5-totals" },
  };
  const bot = { login: "other-factory[bot]", type: "Bot" };
  const merged = { action: "closed", pull_request: pull, repository: shop, sender: bot };
  expect(await walk(merged, "pull_request")).toBe("done");
  expect(hub.history().at(-1)).toMatchObject({
    event: "merge",
    actor: "agent",
    name: "other-factory[bot]",
  });
  const release = { ...merged, pull_request: { ...pull, merged_at: clock(12.5) } };
  expect(await walk(release, "pull_request")).toBe("done");
  expect(await labels("ci-wait", ["agent-working", "ci-wait"], 11)).toBe("done");
  expect(await labels("ci-wait", ["agent-working"], 13)).toBe("done");
  expect(await labels("bug", ["bug", "agent-working"], 13)).toBe("done");
  expect(await labels("ready-for-agent", ["ready-for-agent"], 14)).toBe("ready");
  expect(hub.items.open()).toMatchObject([{ pr: null, specApprovedBy: null }]);
  await hub.event(
    { ...merged, pull_request: { ...pull, head: { ref: "issue-6-x" } } },
    "pull_request",
  );
  expect(hub.items.open()).toHaveLength(1);
  expect(hub.calls).toEqual([]);
});

test("ready-for-agent moves an item to ready from every stage", async () => {
  const paths: WorkItem["stage"][][] = [
    [],
    ["ready"],
    ["ready", "triage"],
    ["ready", "triage", "spec"],
    ["ready", "building"],
    ["ready", "building", "ci-wait"],
    ["ready", "building", "review"],
    ["cancelled"],
  ];
  for (const path of paths) {
    const hub = await setup({ labelRepos: "" }).ready();
    hub.add(5, ...path);
    await hub.event(queued);
    expect([path, hub.state()]).toEqual([path, "ready"]);
  }
});

test("a person's label counts in a repository Pluribus never writes to, also when it was there before", async () => {
  const hub = await setup({ labelRepos: "" }).ready();
  await hub.event(queued);
  const [{ id }] = hub.items.open() as [WorkItem];
  hub.move(id, "building");
  await hub.event(issueEvent("unlabeled", [], "ready-for-agent", { at: 1 }));
  await hub.event(issueEvent("labeled", ["ready-for-agent"], "ready-for-agent", { at: 2 }));
  expect(hub.state()).toBe("ready");
  await hub.event(issueEvent("labeled", ["agent-working"], "agent-working", { at: 3 }));
  hub.move(id, "ready");
  const both = ["ready-for-agent", "agent-working"];
  await hub.event(issueEvent("labeled", both, "ready-for-agent", { at: 4 }));
  expect(hub.state()).toBe("building");
});

test("a delivery that arrives late does not move the item back", async () => {
  const hub = await setup().ready();
  await hub.event(issueEvent("labeled", ["agent-working"], "agent-working", { at: 20 }));
  await hub.event(issueEvent("labeled", ["ready-for-agent"], "ready-for-agent", { at: 19 }));
  expect(hub.state()).toBe("building");
  const old = { at: 19, state: "closed", reason: "not_planned" };
  await hub.event(issueEvent("closed", [], undefined, old));
  expect(hub.state()).toBe("building");
  await hub.event(issueEvent("labeled", ["agent-working", "ci-wait"], "ci-wait", { at: 20 }));
  expect(hub.state()).toBe("ci-wait");

  const closed = (at: number) =>
    issueEvent("closed", [], undefined, { at, state: "closed", reason: "not_planned" });
  await hub.event(issueEvent("reopened", ["agent-working", "ci-wait"], undefined, { at: 31 }));
  await hub.event(closed(30));
  expect(hub.state()).toBe("ci-wait");
  await hub.event(closed(41));
  await hub.event(issueEvent("labeled", ["ready-for-agent"], "ready-for-agent", { at: 40 }));
  expect(hub.state()).toBe("cancelled");
});

test("what the reconcile read is newer than a delivery from before it", async () => {
  const hub = await setup({ labelRepos: "" }).ready();
  for (const number of [5, 6, 7]) hub.issue(number, ["agent-working"], { updated: 90 });
  await hub.connector.tick();
  await hub.event(issueEvent("labeled", ["ready-for-agent"], "ready-for-agent", { at: 90 }));
  await hub.until(() => hub.state() === "building");
  expect(hub.state()).toBe("building");

  const reopened = { at: 300, number: 6 };
  for (const number of [5, 6]) hub.person(number, { state: "CLOSED", stateReason: "NOT_PLANNED" });
  hub.person(7, { state: "CLOSED", stateReason: "COMPLETED" }, 110);
  hub.onRead = async () => {
    if (hub.calls.at(-1) === "read 6")
      await deliver(hub.send, "during", issueEvent("reopened", [], undefined, reopened));
  };
  await hub.reconcile();
  expect([5, 6, 7].map(hub.state)).toEqual(["cancelled", "inbox", "cancelled"]);
  const label = ["labeled", ["ready-for-agent"], "ready-for-agent"] as const;
  await hub.event(issueEvent(label[0], [...label[1]], label[2], { at: 109, number: 7 }));
  expect(hub.state(7)).toBe("cancelled");
  await hub.event(issueEvent("labeled", ["ready-for-agent"], "ready-for-agent", { at: 100 }));
  await hub.until(() => hub.state() === "cancelled");
  expect(hub.state()).toBe("cancelled");
});

test("a move by the factory changes the labels once, and the webhooks that causes change nothing", async () => {
  const hub = await setup().ready();
  hub.onWrite = async (number, action, label) => {
    const { labels, updated } = hub.issues.get(number)!;
    const echo = issueEvent(action, labels, label, { number, sender: app, at: updated });
    expect((await deliver(hub.send, crypto.randomUUID(), echo)).status).toBe(202);
  };
  hub.issue(5, ["bug", "ready-for-agent"]);
  await hub.event(issueEvent("labeled", ["bug", "ready-for-agent"], "ready-for-agent"));
  expect(hub.calls).toEqual([]);

  const [{ id }] = hub.items.open() as [WorkItem];
  hub.move(id, "building");
  await hub.done();
  expect(hub.calls).toEqual(["read 5", "add agent-working", "remove ready-for-agent"]);
  expect(hub.issues.get(5)!.labels).toEqual(["bug", "agent-working"]);
  expect(hub.history()).toHaveLength(2);
  expect(deliveries(hub.db).slice(1)).toMatchObject([
    { action: "labeled", result: "accepted", reason: "the App's own event" },
    { action: "unlabeled", result: "accepted", reason: "the App's own event" },
  ]);
  expect(logs.map((line) => JSON.parse(line)).at(-1)).toMatchObject({
    log: "labels.sync",
    item: id,
    added: ["agent-working"],
    removed: ["ready-for-agent"],
  });

  hub.calls.length = 0;
  hub.move(id, "review");
  await hub.done();
  expect(hub.calls).toEqual(["read 5"]);
  hub.move(id, "ci-wait", "wait");
  await hub.done();
  expect(writes(hub.calls)).toEqual(["add needs-info", "remove agent-working"]);
  await hub.reconcile();
  expect(writes(hub.calls)).toHaveLength(2);
  expect(hub.state()).toBe("ci-wait, waiting");
});

test("only a named repository that is not protected gets a call", async () => {
  for (const [labelRepos, protect] of [
    ["", ["orchard/main"]],
    ["orchard/other", ["orchard/main"]],
    ["orchard/shop", ["orchard/shop"]],
    ["orchard/shop", []],
  ] as [string, string[]][]) {
    const hub = await setup({ labelRepos }).ready(protect);
    hub.issue(5, []);
    hub.add(5, "ready");
    await hub.done();
    expect([labelRepos, protect, hub.calls]).toEqual([labelRepos, protect, []]);
  }
  repositories["orchard/renamed"] = shop.id;
  undo.push(() => delete repositories["orchard/renamed"]);
  const hub = await setup().ready();
  hub.issue(5, []);
  hub.board.protect(["orchard/renamed"]);
  await hub.board.refresh();
  hub.add(5, "ready");
  await hub.done();
  expect(hub.calls).toEqual([]);
});

test("the reconcile only reads a repository that is not named, and reads a finished item once", async () => {
  const hub = await setup({ labelRepos: "" }).ready();
  for (const number of [5, 6]) hub.issue(number, ["ready-for-agent"]);
  await hub.connector.tick();
  const [first, second] = hub.items.open();
  hub.move(first!.id, "building");
  hub.move(second!.id, "cancelled");
  hub.person(6, { state: "CLOSED", stateReason: "NOT_PLANNED" });
  await hub.reconcile();
  expect(hub.calls).toEqual(["page 0", "merged", "page 0", "merged"]);
  expect(hub.state()).toBe("building");
  expect(logs).toEqual([]);
});

test("a repository that became protected after the read gets no write", async () => {
  const hub = await setup().ready();
  hub.issue(5, []);
  hub.onRead = async () => void (repositories["orchard/main"] = shop.id);
  undo.push(() => (repositories["orchard/main"] = 1));
  hub.add(5, "ready");
  await hub.done();
  expect([hub.calls[0], writes(hub.calls)]).toEqual(["read 5", []]);
  expect(logs.at(-1)).toContain("Read-only repository");
});

test("a name that now belongs to another repository is not followed", async () => {
  const hub = await setup().ready();
  hub.issue(5, ["ready-for-agent"]);
  hub.failing.add("same repository");
  await hub.connector.tick();
  expect(hub.calls).toEqual(["page 0"]);
  expect(hub.items.open()).toEqual([]);
});

test("an App installed after the start is found within the hour", async () => {
  const hub = setup();
  hub.issue(5, ["ready-for-agent"]);
  hub.board.protect(["orchard/main"]);
  await hub.connector.tick();
  while (!hub.board.installed(shop.id)) await Bun.sleep(1);
  await hub.connector.tick();
  expect(hub.state()).toBe("ready");
});

test("the reconcile reads every page and adds each issue once", async () => {
  for (const [count, pages] of [
    [101, ["page 0", "page 100"]],
    [250, ["page 0", "page 100", "page 200"]],
  ] as const) {
    const hub = await setup().ready();
    for (let number = 1; number <= count; number++) hub.issue(number, ["ready-for-agent"]);
    hub.issue(1000, ["bug"]);
    await hub.connector.tick();
    expect(hub.calls).toEqual([...pages, "merged"]);
    expect(hub.items.open()).toHaveLength(count);
    expect(hub.items.open().every((item) => item.stage === "ready")).toBe(true);
    expect(hub.history()[0]).toMatchObject({ actor: "system", name: "github reconcile" });
    await hub.reconcile();
    expect(hub.history()).toHaveLength(count);
    expect(writes(hub.calls)).toEqual([]);
  }
});

test("the reconcile runs at once, then hourly, and never twice at a time", async () => {
  const hub = await setup().ready();
  hub.issue(5, ["ready-for-agent"]);
  let running = 0;
  let most = 0;
  hub.onRead = async () => {
    most = Math.max(most, ++running);
    await Bun.sleep(5);
    running--;
  };
  await Promise.all([hub.connector.tick(), hub.connector.tick()]);
  expect(hub.calls).toEqual(["page 0", "merged"]);
  await Promise.all([hub.reconcile(), hub.reconcile(), hub.reconcile()]);
  expect(hub.calls).toHaveLength(8);
  expect(most).toBe(1);
});

test("drift is repaired toward the side that changed, and toward GitHub when both did", async () => {
  const hub = await setup().ready();
  for (const number of [1, 2, 3, 4, 6, 7]) hub.issue(number, ["ready-for-agent"]);
  await hub.connector.tick();
  const ids = hub.items.open().map((item) => item.id);

  hub.failing.add("add agent-working");
  hub.person(1, { labels: ["agent-working"] });
  hub.move(ids[1]!, "building");
  hub.move(ids[2]!, "building");
  hub.person(3, { labels: ["ready-for-human"] });
  hub.person(4, { labels: [] });
  hub.move(ids[4]!, "building");
  await hub.done();
  hub.person(6, { labels: [] });
  hub.person(7, { labels: ["needs-info", "ready-for-agent"] });
  const states = () => [1, 2, 3, 4, 6, 7].map((number) => hub.state(number));
  expect(states()).toEqual([
    "ready",
    "building",
    "building, waiting",
    "ready",
    "building",
    "ready",
  ]);
  expect(logs.at(-1)).toContain("GitHub request failed");
  hub.failing.clear();
  await hub.reconcile();
  expect(states()).toEqual([
    "building",
    "building",
    "building, waiting",
    "inbox",
    "building",
    "ready, waiting",
  ]);
  expect([1, 2, 3, 4, 6, 7].map((number) => hub.issues.get(number)!.labels)).toEqual([
    ["agent-working"],
    ["agent-working"],
    ["ready-for-human"],
    [],
    [],
    ["needs-info", "ready-for-agent"],
  ]);
  const [calls, events] = [writes(hub.calls).length, hub.history().length];
  await hub.reconcile();
  expect([writes(hub.calls).length, hub.history().length]).toEqual([calls, events]);
});

test("a person who takes labels off is followed or left alone, not overruled", async () => {
  const hub = await setup().ready();
  const all = ["ready-for-agent", "agent-working", "needs-info"];
  await hub.event(issueEvent("labeled", all, "needs-info", { number: 6 }));
  expect(hub.state(6)).toBe("building, waiting");
  const left = ["ready-for-agent", "needs-info"];
  await hub.event(issueEvent("unlabeled", left, "agent-working", { number: 6, at: 1 }));
  expect(hub.state(6)).toBe("ready, waiting");

  hub.issue(5, ["agent-working"]);
  await hub.connector.tick();
  hub.person(5, { labels: [] });
  await hub.reconcile();
  await hub.reconcile();
  expect(hub.state()).toBe("building");
  expect(writes(hub.calls)).toEqual([]);
});

test("a write that failed halfway is finished, not read back as a person's change", async () => {
  const hub = await setup().ready();
  hub.issue(5, ["agent-working"]);
  await hub.connector.tick();
  const [{ id }] = hub.items.open() as [WorkItem];
  hub.failing.add("remove agent-working");
  hub.move(id, "ready");
  await hub.done();
  expect(hub.issues.get(5)!.labels).toEqual(["agent-working", "ready-for-agent"]);
  const labels = ["bug", "agent-working", "ready-for-agent"];
  hub.person(5, { labels });
  const { updated: at } = hub.issues.get(5)!;
  await hub.event(issueEvent("labeled", labels, "bug", { at }));
  expect(hub.state()).toBe("ready");
  hub.failing.clear();
  await hub.reconcile();
  expect(hub.state()).toBe("ready");
  expect(hub.issues.get(5)!.labels).toEqual(["bug", "ready-for-agent"]);
});

test("an unrelated label does not undo a move whose labels are not written yet", async () => {
  const hub = await setup({ labelRepos: "" }).ready();
  await hub.event(issueEvent("labeled", ["agent-working"], "agent-working"));
  hub.move(hub.items.open()[0]!.id, "wait");
  await hub.event(issueEvent("labeled", ["agent-working", "bug"], "bug", { at: 5 }));
  expect(hub.state()).toBe("building, waiting");
});

test("a page read before a newer webhook does not undo it", async () => {
  const hub = await setup().ready();
  hub.issue(5, ["ready-for-agent"]);
  await hub.connector.tick();
  hub.issue(6, ["ready-for-agent"]);
  hub.onRead = async () => {
    hub.onRead = async () => {};
    queueMicrotask(() =>
      hub.event(issueEvent("labeled", ["agent-working"], "agent-working", { at: 300 })),
    );
    await Bun.sleep(1);
  };
  await hub.reconcile();
  expect([hub.state(5), hub.state(6)]).toEqual(["building", "ready"]);
});

test("an item whose issue closed ends as done with its merged PR, or as cancelled", async () => {
  const hub = await setup().ready();
  const closed = (pulls: Issue["pulls"], stateReason: string | null = "COMPLETED") => ({
    state: "CLOSED",
    stateReason,
    labels: ["agent-working"],
    pulls,
  });
  const cases: [Partial<Issue>, string][] = [
    [
      closed([
        { merged: false, linked: true },
        { merged: true, linked: true },
      ]),
      "done",
    ],
    [closed([{ merged: true, branch: "issue-2-totals" }]), "done"],
    [closed([{ merged: true, body: "Closes #3" }]), "done"],
    [closed([]), "cancelled"],
    [closed([{ merged: true, body: "See #5" }]), "cancelled"],
    [closed([{ merged: false, body: "Closes #6" }]), "cancelled"],
    [closed([{ merged: true, branch: "issue-7-x", repo: "orchard/other" }]), "cancelled"],
    [closed([{ merged: true, body: "Closes #8" }], "NOT_PLANNED"), "cancelled"],
    [closed([{ merged: true, body: "Closes #9" }], "DUPLICATE"), "cancelled"],
  ];
  cases.forEach(([issue], i) => {
    hub.issue(i + 1, [], issue);
    hub.add(i + 1);
  });
  hub.issue(20, ["agent-working"]);
  hub.failing.add("read 21");
  hub.issue(21, [], closed([]));
  hub.add(21);
  hub.issue(22, [], closed([]));
  hub.add(22, "ready", "building", "wait");
  await hub.connector.tick();
  await hub.done();
  expect(cases.map((_, i) => hub.state(i + 1))).toEqual(cases.map(([, stage]) => stage));
  expect(hub.items.find("https://github.com/orchard/shop/issues/1")?.pr).toBe(
    "https://github.com/orchard/shop/pull/2",
  );
  expect([20, 21, 22].map(hub.state)).toEqual(["building", "inbox", "cancelled"]);
  expect(logs.some((line) => JSON.parse(line).issue === 21)).toBe(true);
  expect(hub.issues.get(1)!.labels).toEqual([]);
});

test("a label left on a finished item is removed at the next reconcile", async () => {
  for (const [stage, stateReason] of [
    ["cancelled", "NOT_PLANNED"],
    ["done", "COMPLETED"],
  ] as const) {
    const hub = await setup().ready();
    hub.issue(5, ["agent-working"]);
    await hub.connector.tick();
    hub.failing.add("remove agent-working");
    hub.person(5, { state: "CLOSED", stateReason }, 100);
    if (stage === "done") await hub.event(merge(100), "pull_request");
    else await hub.event(closedAs("not_planned", 100));
    expect([hub.state(), hub.issues.get(5)!.labels]).toEqual([stage, ["agent-working"]]);
    hub.failing.clear();
    await hub.reconcile();
    expect([hub.state(), hub.issues.get(5)!.labels]).toEqual([stage, []]);
    expect(writes(hub.calls)).toEqual(["remove agent-working"]);
    const { length } = hub.calls;
    await hub.reconcile();
    expect(hub.calls.slice(length)).toEqual(["page 0", "merged"]);
  }
});

test("an issue closed as completed keeps its item until the reconcile, also when the item moves", async () => {
  const hub = await setup().ready();
  hub.issue(5, [], { state: "CLOSED", stateReason: "COMPLETED" });
  hub.add(5, "ready");
  await hub.done();
  expect([hub.state(), hub.issues.get(5)!.labels]).toEqual(["ready", ["ready-for-agent"]]);
  await hub.reconcile();
  expect([hub.state(), hub.issues.get(5)!.labels]).toEqual(["cancelled", []]);
});

test("a database from before the connector opens with its items", async () => {
  const old = new Database();
  old.run(
    "CREATE TABLE work_items(id INTEGER PRIMARY KEY,title TEXT,kind TEXT,issue TEXT UNIQUE COLLATE NOCASE,stage TEXT,waitingOnYou INTEGER DEFAULT 0,specApprovedBy TEXT,pr TEXT,version INTEGER DEFAULT 1,updated TEXT)",
  );
  old.run(
    "INSERT INTO work_items VALUES(1,'Fix totals','fix','https://github.com/orchard/shop/issues/5','building',0,NULL,NULL,3,'2026-12-31T00:00:00.000Z')",
  );
  const hub = await setup({ old }).ready();
  expect(hub.items.open()).toMatchObject([{ id: 1, title: "Fix totals", stage: "building" }]);
  hub.issue(5, []);
  await hub.connector.tick();
  expect(hub.issues.get(5)!.labels).toEqual(["agent-working"]);
});

test("the running server reconciles on its refresh and takes the label off after a merge", async () => {
  env({
    GITHUB_WEBHOOK_URL: hook,
    GITHUB_WEBHOOK_SECRET: undefined,
    GITHUB_LABEL_REPOS: "Orchard/Shop",
    GITHUB_APP_REPOSITORY: undefined,
    FACTORY_PATH: undefined,
  });
  const hub = fakeGithub();
  hub.issue(5, ["agent-working"]);
  const { publish, refreshFactories, send } = serve(withApp());
  const definition = {
    name: "Main",
    description: "",
    version: "1",
    repositories: ["orchard/main"],
    workers: [],
    automations: [],
    scorers: [],
    benchmarks: [],
    files: [],
  };
  publish({ name: "Main", stages: [], edges: [], runs: [], definition });
  while (!hub.calls.length) {
    refreshFactories();
    await Bun.sleep(5);
  }
  const pull_request = {
    html_url: "https://github.com/orchard/shop/pull/7",
    merged_at: clock(200),
    body: "Closes #5",
    head: { ref: "tidy" },
  };
  const merged = { action: "closed", pull_request, repository: shop };
  expect((await deliver(send, "one", merged, "pull_request")).status).toBe(202);
  while (hub.issues.get(5)!.labels.length) await Bun.sleep(5);
  expect(hub.calls).toEqual(["page 0", "merged", "read 5", "remove agent-working"]);
});

const merge = (at: number, branch = "issue-5-totals") => ({
  action: "closed",
  pull_request: {
    html_url: "https://github.com/orchard/shop/pull/7",
    merged_at: clock(at),
    body: null,
    head: { ref: branch },
  },
  repository: shop,
});
const closedAs = (reason: string, at: number) =>
  issueEvent("closed", [], undefined, { at, state: "closed", reason });
const item = (hub: ReturnType<typeof setup>) =>
  hub.items.find("https://github.com/orchard/shop/issues/5")!;

test("a lost merge webhook is repaired while the issue stays open", async () => {
  for (const pull of [{ body: "Closes #5" }, { branch: "issue-5-totals" }]) {
    const hub = await setup().ready();
    const events = [
      { at: 50, by: "sam", label: "agent-working" },
      { at: 60, by: "sam", label: "bug" },
    ];
    hub.issue(5, ["agent-working"], { events });
    await hub.connector.tick();
    hub.issues.get(5)!.pulls = [{ merged: true, ...pull }];
    await hub.reconcile();
    expect([hub.state(), hub.issues.get(5)!.labels]).toEqual(["done", []]);
    expect(item(hub).pr).toBe("https://github.com/orchard/shop/pull/1");
    await hub.reconcile();
    hub.person(5, { labels: ["ready-for-agent"] }, 200);
    await hub.reconcile();
    expect(hub.state()).toBe("ready");
    expect(logs.filter((line) => line.includes("error"))).toEqual([]);
  }
  const hub = await setup().ready();
  hub.issue(5, [], { pulls: [{ merged: true, body: "Closes #5", at: 50 }] });
  hub.person(5, { labels: ["ready-for-agent"] });
  await hub.connector.tick();
  await hub.reconcile();
  expect(hub.state()).toBe("ready");
  hub.person(5, { labels: ["agent-working"] }, 200);
  hub.issues.get(5)!.pulls = [{ merged: true, body: "Closes #5", at: 210 }];
  await hub.reconcile();
  expect([hub.state(), hub.issues.get(5)!.labels]).toEqual(["done", []]);
});

test("a missed merge counts once, also when Pluribus wrote a label after it", async () => {
  const hub = await setup().ready();
  hub.issue(5, ["agent-working"]);
  await hub.connector.tick();
  await hub.done();
  hub.issues.get(5)!.pulls = [80, 90, 85].map((at) => ({ merged: true, body: "Closes #5", at }));
  hub.move(item(hub).id, "ci-wait");
  await hub.done();
  expect(writes(hub.calls)).toEqual(["add ci-wait"]);
  await hub.reconcile();
  expect([hub.state(), hub.issues.get(5)!.labels]).toEqual(["done", []]);
  hub.items.apply(item(hub), { type: "reopen", by: foreman }, { specRequiredFor: [] });
  hub.move(item(hub).id, "ready");
  await hub.done();
  await hub.reconcile();
  expect([hub.state(), hub.issues.get(5)!.labels]).toEqual(["ready", ["ready-for-agent"]]);
});

test("a reopened issue starts over also when its closing changed nothing", async () => {
  for (const [labels, stage] of [
    [[], "inbox"],
    [["agent-working"], "building"],
  ] as const) {
    const hub = await setup({ labelRepos: "" }).ready();
    const id = hub.add(5, "ready", "triage", "spec");
    const by: AuthenticatedActor = { kind: "human", name: "sam" };
    hub.items.apply(hub.items.get(id)!, { type: "approve-spec", by }, { specRequiredFor: [] });
    hub.move(id, "building", "wait");
    await hub.event(closedAs("completed", 1));
    const { length } = hub.history();
    await hub.event(issueEvent("reopened", [...labels], undefined, { at: 2 }));
    expect(item(hub)).toMatchObject({ stage, specApprovedBy: null, waitingOnYou: false });
    expect(
      hub
        .history()
        .slice(length)
        .map((row) => row.toStage),
    ).toContain("inbox");
  }
});

test("a second installation is found within the hour and reconciled at once", async () => {
  const hub = await setup().ready();
  const db = new Database();
  const items = workItems(db);
  hub.connector.attach({ id: barn.id, repo: barn.full_name, db, items });
  const refresh = spyOn(hub.board, "refresh");
  hub.issue(5, ["ready-for-agent"]);
  await hub.connector.tick();
  expect([refresh.mock.calls.length, items.open().length]).toEqual([1, 0]);
  hub.installations.push({ id: 10, repositories: [barn] });
  await hub.reconcile();
  expect([refresh.mock.calls.length, items.open().length]).toEqual([2, 1]);
  await hub.reconcile();
  expect(refresh.mock.calls.length).toBe(2);
});

test("a failed refresh of the installations is tried again after a minute", async () => {
  const hub = setup();
  hub.board.protect(["orchard/main"]);
  hub.failing.add("installations");
  const refresh = spyOn(hub.board, "refresh");
  const after = async (milliseconds: number) => {
    setSystemTime(Date.now() + milliseconds);
    undo.push(() => setSystemTime());
    await hub.connector.tick();
    await Bun.sleep(20);
    return refresh.mock.calls.length;
  };
  expect(await after(0)).toBe(1);
  expect(await after(15000)).toBe(1);
  expect(await after(46000)).toBe(2);
});

test("a merge from before the issue's latest round does not finish its item", async () => {
  const hub = await setup({ labelRepos: "" }).ready();
  const { length } = hub.history();
  await hub.event(issueEvent("reopened", ["ready-for-agent"], undefined, { at: 10 }));
  expect(hub.history().slice(length)).toMatchObject([{ toStage: "ready" }]);
  await hub.event(merge(9), "pull_request");
  expect(hub.state()).toBe("ready");
  await hub.event(merge(20), "pull_request");
  expect(hub.state()).toBe("done");
  await hub.event(issueEvent("labeled", ["ready-for-agent"], "ready-for-agent", { at: 30 }));
  await hub.event(issueEvent("unlabeled", ["ready-for-agent"], "needs-info", { at: 31 }));
  await hub.event(merge(25), "pull_request");
  expect(hub.state()).toBe("ready");

  hub.issue(5, [], { pulls: [{ merged: true, body: "Closes #5", at: 35, linked: true }] });
  hub.person(5, { state: "CLOSED" }, 40);
  hub.person(5, { state: "OPEN" }, 50);
  hub.person(5, { state: "CLOSED", stateReason: "COMPLETED" }, 60);
  await hub.reconcile();
  expect(hub.state()).toBe("cancelled");
});

test("closing as not planned after a merge cancels, and one from before it does not", async () => {
  for (const [at, stage] of [
    [20, "cancelled"],
    [5, "done"],
  ] as const) {
    const hub = await setup({ labelRepos: "" }).ready();
    await hub.event(issueEvent("labeled", ["agent-working"], "agent-working"));
    await hub.event(merge(10), "pull_request");
    await hub.event(closedAs("not_planned", at));
    expect([at, hub.state()]).toEqual([at, stage]);
  }
});

test("a half-done label write does not bring a cancelled item back", async () => {
  const hub = await setup().ready();
  hub.issue(5, ["agent-working"]);
  await hub.connector.tick();
  await hub.done();
  const [{ id }] = hub.items.open() as [WorkItem];
  hub.failing.add("remove agent-working");
  hub.move(id, "ready");
  await hub.done();
  hub.failing.add("read 5");
  hub.move(id, "cancelled");
  await hub.done();
  hub.failing.clear();
  await hub.reconcile();
  expect([hub.state(), hub.issues.get(5)!.labels]).toEqual(["cancelled", []]);
});

test("a person's change after a half-done label write is followed", async () => {
  const hub = await setup().ready();
  hub.issue(5, ["agent-working"]);
  await hub.connector.tick();
  await hub.done();
  hub.failing.add("remove agent-working");
  hub.move(item(hub).id, "ready");
  await hub.done();
  hub.person(5, { labels: ["agent-working"] });
  const { updated: at } = hub.issues.get(5)!;
  await hub.event(issueEvent("unlabeled", ["agent-working"], "ready-for-agent", { at }));
  expect(hub.state()).toBe("building");
  hub.move(item(hub).id, "ready");
  await hub.done();
  hub.person(5, { labels: ["agent-working", "ready-for-agent", "needs-info"] });
  await hub.reconcile();
  expect(hub.state()).toBe("building, waiting");
  hub.person(5, { labels: ["ready-for-agent"] });
  await hub.reconcile();
  expect(hub.state()).toBe("ready");
});

test("a label write goes on when an unrelated delivery arrives during the read or the write", async () => {
  for (const during of ["onRead", "onWrite"] as const) {
    const hub = await setup().ready();
    hub.issue(5, ["ready-for-agent"]);
    await hub.connector.tick();
    await hub.done();
    hub[during] = async () => {
      hub[during] = async () => {};
      const labels = [...hub.issues.get(5)!.labels, "bug"];
      hub.person(5, { labels });
      const { updated: at } = hub.issues.get(5)!;
      await deliver(hub.send, "during", issueEvent("labeled", labels, "bug", { at }));
    };
    hub.move(item(hub).id, "building");
    await hub.done();
    expect([during, hub.issues.get(5)!.labels.sort()]).toEqual([during, ["agent-working", "bug"]]);
  }
});

test("a read older than the last webhook is repeated, then left for the next reconcile", async () => {
  const hub = await setup().ready();
  hub.issue(5, []);
  await hub.event(issueEvent("labeled", ["agent-working"], "agent-working", { at: 300 }));
  hub.move(item(hub).id, "ready");
  await hub.done();
  expect(hub.calls).toEqual(Array(5).fill("read 5"));
  expect(logs.at(-1)).toContain("older issue");
});

test("labels a person changes during a write are not overwritten", async () => {
  const hub = await setup().ready();
  hub.issue(5, ["ready-for-agent"]);
  await hub.connector.tick();
  const send = async (action: string, label: string) => {
    const { labels, updated: at } = hub.issues.get(5)!;
    await deliver(hub.send, crypto.randomUUID(), issueEvent(action, labels, label, { at }));
  };
  hub.onWrite = async (_, action) => {
    hub.onWrite = async () => {};
    if (action !== "labeled") return;
    hub.person(5, { labels: ["ready-for-agent", "agent-working", "needs-info"] });
    await send("labeled", "needs-info");
    hub.person(5, { labels: ["ready-for-agent", "needs-info"] });
    await send("unlabeled", "agent-working");
  };
  hub.move(hub.items.open()[0]!.id, "building");
  await hub.done();
  expect(hub.issues.get(5)!.labels).toEqual(["ready-for-agent", "needs-info"]);
  expect(hub.state()).toBe("ready, waiting");
});

test("a label removed on GitHub is not written back when the factory moved the item", async () => {
  const hub = await setup().ready();
  hub.issue(5, ["ready-for-agent"]);
  await hub.connector.tick();
  hub.person(5, { labels: [] });
  hub.move(hub.items.open()[0]!.id, "building");
  await hub.done();
  await hub.reconcile();
  expect([hub.state(), hub.issues.get(5)!.labels]).toEqual(["building", []]);
  expect(writes(hub.calls)).toEqual([]);
});

test("a reopening in the same second as the read of the closed issue counts", async () => {
  const hub = await setup({ labelRepos: "" }).ready();
  hub.issue(5, ["ready-for-agent"]);
  await hub.connector.tick();
  hub.person(5, { state: "CLOSED", stateReason: "NOT_PLANNED", labels: [] }, 100);
  await hub.reconcile();
  expect(hub.state()).toBe("cancelled");
  hub.person(5, { state: "OPEN", stateReason: "REOPENED" }, 100);
  await hub.event(issueEvent("reopened", [], undefined, { at: 100 }));
  await Bun.sleep(20);
  expect(hub.state()).toBe("inbox");
});

test("an issue labelled, closed and reopened within one second is followed to the end", async () => {
  for (const lost of [false, true]) {
    const hub = await setup({ labelRepos: "" }).ready();
    hub.issue(5, ["ready-for-agent"], { updated: 5, events: [{ at: 5, by: "sam" }] });
    await hub.event(issueEvent("labeled", ["ready-for-agent"], "ready-for-agent", { at: 5 }));
    await hub.event(closedAs("not_planned", 5));
    if (!lost) await hub.event(issueEvent("reopened", ["ready-for-agent"], undefined, { at: 5 }));
    await hub.until(() => hub.state() === "ready");
    expect([lost, hub.state()]).toEqual([lost, "ready"]);
  }
});

test("two label events of one second are settled by reading the issue once", async () => {
  const hub = await setup({ labelRepos: "" }).ready();
  const both = ["agent-working", "ci-wait"];
  hub.issue(5, both, { updated: 5 });
  await hub.event(issueEvent("labeled", both, "ci-wait", { at: 5 }));
  await hub.event(issueEvent("labeled", ["agent-working"], "agent-working", { at: 5 }));
  await hub.until(() => hub.calls.length > 0 && hub.state() === "ci-wait");
  await Bun.sleep(20);
  expect([hub.state(), hub.calls]).toEqual(["ci-wait", ["read 5"]]);

  hub.move(item(hub).id, "cancelled");
  hub.person(5, { labels: [...both, "needs-info"] }, 5);
  await hub.event(issueEvent("labeled", [...both, "needs-info"], "needs-info", { at: 5 }));
  expect(hub.state()).toBe("ci-wait, waiting");
});

test("a repository that became protected takes no more deliveries, by name or by id", async () => {
  repositories["orchard/renamed"] = shop.id;
  undo.push(() => delete repositories["orchard/renamed"]);
  for (const name of ["Orchard/Shop", "orchard/renamed"]) {
    const hub = await setup().ready();
    hub.board.protect([name]);
    await hub.board.refresh();
    expect((await deliver(hub.send, "one", queued)).status).toBe(202);
    expect(hub.items.open()).toEqual([]);
    expect(deliveries(hub.main)).toMatchObject([
      { result: "rejected", reason: "read-only repository", payload: null },
    ]);
    expect(deliveries(hub.db)).toEqual([]);
  }
});

test("a protected repository does not disconnect the others of its installation", async () => {
  const hub = setup();
  hub.installations[0]!.repositories.unshift({ id: 1, full_name: "orchard/main" });
  await hub.ready();
  expect(hub.board.installed(shop.id)).toBe("orchard/shop");
  expect(hub.board.installed(1)).toBeUndefined();
  const single = projects(withApp(), "orchard/main");
  single.protect(["orchard/main"]);
  expect(await single.refresh()).toBe(false);
  hub.installations[0]!.repositories.unshift({ id: 5, full_name: "orchard/barn" });
  expect(await hub.board.refresh()).toBe(false);
  expect(hub.board.installed(shop.id)).toBeUndefined();
});
