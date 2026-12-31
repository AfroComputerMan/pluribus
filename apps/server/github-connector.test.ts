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
const barn = { id: 88, full_name: "orchard/barn" };
const sam = { login: "sam", type: "User" };
const app = { login: "pluribus-factory[bot]", type: "Bot" };
const otherBot = { login: "other-factory[bot]", type: "Bot" };
const foreman: AuthenticatedActor = { kind: "agent", name: "foreman" };
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

let undo: (() => void)[];
let logs: string[];
let repositories: Record<string, number>;
let onLookup: () => Promise<void>;
beforeEach(() => {
  logs = [];
  repositories = { "orchard/shop": 77, "orchard/main": 1, "orchard/barn": 88 };
  onLookup = async () => {};
  setSystemTime(new Date("2026-12-31T10:00:00Z"));
  const line = spyOn(console, "log").mockImplementation((text) => void logs.push(text));
  const spawn = spyOn(Bun, "spawn").mockImplementation(((command: string[]) => {
    const repo = command.join(" ").match(/^gh api repos\/(\S+) /)?.[1];
    if (!repo) throw Error("Only repository lookups run in these tests");
    const stdout = JSON.stringify([repositories[repo], repo]);
    return { stdout, exited: onLookup().then(() => 0) };
  }) as never);
  undo = [() => line.mockRestore(), () => spawn.mockRestore(), () => setSystemTime()];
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
  async function connected(calls: string[]) {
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
    while (!calls.includes("changed 0")) {
      refreshFactories();
      await Bun.sleep(5);
    }
  }
  return { db, stop, port: server.port!, send, connected };
}
type Send = (init: RequestInit) => Promise<Response>;
const sign = (body: string, key = secret) =>
  "sha256=" + createHmac("sha256", key).update(body).digest("hex");
function deliver(send: Send, id: string, payload: object, headers = {}) {
  const body = JSON.stringify(payload);
  return send({
    method: "POST",
    body,
    headers: {
      "X-GitHub-Delivery": id,
      "X-GitHub-Event": "pull_request" in payload ? "pull_request" : "issues",
      "X-Hub-Signature-256": sign(body),
      ...headers,
    },
  });
}
const queued = {
  action: "labeled",
  issue: {
    number: 5,
    title: "Fix totals",
    updated_at: "2026-12-31T09:00:00Z",
    labels: [{ name: "ready-for-agent" }],
  },
  repository: shop,
  sender: sam,
};
const deliveries = (db: Database) =>
  db.query("SELECT id,event,action,repository,result,reason,payload FROM deliveries").all();

type Who = { login: string; type: string } | null;
type Issue = {
  title: string;
  open: boolean;
  reason: string | null;
  labels: string[];
  updated: number;
  events: { id: string; type: string; at: number; who: Who; label?: string }[];
};
type Pull = {
  merged?: boolean;
  body?: string;
  branch?: string;
  closes?: number;
  repo?: string;
  who?: Who;
};
type Change = { labels?: string[]; open?: true; closed?: string };
type When = { who?: Who; sameSecond?: boolean };
const stamp = (at: number) => new Date(at).toISOString().replace(/\.\d+/, "");
const names = (labels: string[]) => labels.map((name) => ({ name }));
const pass = ["merged 0", "labelled 0", "changed 0"];

function withApp(db = new Database()) {
  db.run("CREATE TABLE github_app(id INTEGER PRIMARY KEY,settings TEXT)");
  db.run("INSERT INTO github_app VALUES(1,?)", [
    JSON.stringify({ appId: 3, privateKey, slug: "pluribus-factory", webhookSecret: secret }),
  ]);
  return db;
}
function fakeGithub() {
  const issues = new Map<number, Issue>();
  const pulls: (Pull & { url: string; at: number; updated: number })[] = [];
  const calls: string[] = [];
  const failing = new Set<string>();
  const installations = [{ id: 9, repositories: [shop] }];
  const hooks = {
    onRead: async () => {},
    onWrite: async (_echoes: object[]) => {},
  };
  let granted: Record<string, string> = {};
  let events = 0;
  function now({ sameSecond }: When) {
    if (!sameSecond) setSystemTime(Date.now() + 1000);
    return Date.now();
  }
  function issue(number: number, labels: string[] = [], changes: Partial<Issue> = {}) {
    const base = { title: "Fix totals", open: true, reason: null, updated: now({}), events: [] };
    issues.set(number, { ...base, labels: [], ...changes });
    if (labels.length) change(number, { labels });
  }
  function change(number: number, { labels, open, closed }: Change, when: When = {}) {
    const issue = issues.get(number)!;
    const { who = sam } = when;
    const at = now(when);
    const payloads: object[] = [];
    function note(action: string, type: string, label?: string) {
      issue.events.push({ id: "event " + events++, type, at, who, label });
      issue.updated = at;
      payloads.push({
        action,
        issue: { number, title: issue.title, updated_at: stamp(at), labels: names(issue.labels) },
        repository: shop,
        sender: who ?? undefined,
      });
    }
    for (const label of labels?.filter((name) => !issue.labels.includes(name)) ?? []) {
      issue.labels = [...issue.labels, label];
      note("labeled", "LabeledEvent", label);
    }
    for (const label of issue.labels.filter((name) => labels && !labels.includes(name))) {
      issue.labels = issue.labels.filter((name) => name !== label);
      note("unlabeled", "UnlabeledEvent", label);
    }
    if (open) {
      Object.assign(issue, { open: true, reason: "REOPENED" });
      note("reopened", "ReopenedEvent");
    }
    if (closed) {
      Object.assign(issue, { open: false, reason: closed });
      note("closed", "ClosedEvent");
    }
    return payloads;
  }
  function pull(pull: Pull, when: When = {}) {
    const at = now(when);
    const url = "https://github.com/orchard/shop/pull/" + (pulls.length + 1);
    const { merged = true, who = sam } = pull;
    pulls.push({ ...pull, merged, who, url, at, updated: at });
    return {
      action: "closed",
      pull_request: {
        html_url: url,
        merged_at: merged ? stamp(at) : null,
        body: pull.body ?? null,
        head: { ref: pull.branch ?? "tidy" },
      },
      repository: shop,
      sender: who ?? undefined,
    };
  }
  const actor = (who: Who | undefined) =>
    who ? { __typename: who.type, login: who.login.replace("[bot]", "") } : null;
  const pullNode = ({ url, merged, at, updated, who, branch, body }: (typeof pulls)[number]) => ({
    url,
    mergedAt: merged ? stamp(at) : null,
    mergedBy: actor(who),
    updatedAt: stamp(updated),
    headRefName: branch ?? "tidy",
    body: body ?? "",
  });
  function issueNode(number: number, query: string, before?: string) {
    const { title, open, reason, labels, updated, events } = issues.get(number)!;
    const end = Number(before ?? events.length);
    const start = Math.max(0, end - 100);
    return {
      number,
      title,
      state: open ? "OPEN" : "CLOSED",
      stateReason: reason,
      updatedAt: stamp(updated),
      labels: { nodes: names(labels) },
      closedByPullRequestsReferences: {
        nodes: pulls
          .filter(
            ({ closes, merged }) =>
              closes === number && (!merged || query.includes("includeClosedPrs:true")),
          )
          .map(pullNode),
      },
      timelineItems: {
        pageInfo: { hasPreviousPage: start > 0, startCursor: String(start) },
        nodes: events.slice(start, end).map(({ id, type, at, who, label }) => ({
          id,
          __typename: type,
          createdAt: stamp(at),
          actor: actor(who),
          ...(label ? { label: { name: label } } : {}),
        })),
      },
    };
  }
  function query({ query, variables }: Record<string, any>) {
    const { owner, name, number, after, since } = variables;
    const databaseId = failing.has("same repository") ? 78 : repositories[owner + "/" + name];
    const from = Number(after ?? 0);
    const page = (nodes: unknown[]) => ({
      nodes: nodes.slice(from, from + 100),
      pageInfo: { hasNextPage: nodes.length > from + 100, endCursor: String(from + 100) },
    });
    const answer = (call: string, found: object) => {
      calls.push(call);
      const errors = failing.has(call) ? [{ type: "NOT_FOUND" }] : undefined;
      return { data: { repository: { databaseId, ...found } }, errors };
    };
    if (number)
      return answer("read " + number, { issue: issueNode(number, query, variables.before) });
    if (query.includes("pullRequests(")) {
      const merged = pulls.filter(({ merged, repo }) => merged && !repo);
      merged.sort((a, b) => a.updated - b.updated);
      if (query.includes("direction:DESC")) merged.reverse();
      return answer("merged " + from, { pullRequests: page(merged.map(pullNode)) });
    }
    const byUpdate = [...issues].sort(([, a], [, b]) => a.updated - b.updated);
    const wanted = since
      ? byUpdate.filter(([, { updated }]) => updated >= Date.parse(since))
      : [...issues].filter(
          ([, { open, labels }]) =>
            open && labels.some((label) => query.includes(JSON.stringify(label))),
        );
    const call = (since ? "changed " : "labelled ") + from;
    return answer(call, { issues: page(wanted.map(([number]) => issueNode(number, query))) });
  }
  async function answer(path: string, method: string, body: Record<string, any>, token: string) {
    if (path.startsWith("/app/installations?")) {
      if (failing.has("installations")) return;
      const permissions = { issues: "write" };
      return installations.map(({ id }) => ({ id, account: { login: "orchard" }, permissions }));
    }
    const [, installation] = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/) ?? [];
    if (installation) {
      if (!installations.some(({ id }) => id === Number(installation))) return;
      if (body.permissions) granted = body.permissions;
      return { token: "made-up token " + installation };
    }
    if (path.startsWith("/installation/repositories")) {
      const own = installations.find(({ id }) => token.endsWith(" " + id))!.repositories;
      return { repositories: own.map((r) => ({ ...r, has_issues: true, archived: false })) };
    }
    if (path === "/graphql") {
      if (granted.pull_requests !== "read") throw Error("Merged PRs need pull_requests: read");
      const found = query(body);
      await hooks.onRead();
      return found;
    }
    const [, number, name] =
      path.match(/^\/repos\/orchard\/shop\/issues\/(\d+)\/labels(?:\/(.+))?$/) ?? [];
    const issue = issues.get(Number(number));
    if (!issue || granted.issues !== "write") throw Error("Unexpected " + method + " " + path);
    const call = method === "POST" ? "add " + body.labels : "remove " + name;
    if (failing.has(call)) return;
    calls.push(call);
    const labels =
      method === "POST"
        ? [...issue.labels, ...body.labels]
        : issue.labels.filter((label) => label !== name);
    await hooks.onWrite(change(Number(number), { labels }, { who: app }));
    return names(issue.labels);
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
  const access = () => granted.issues;
  return { issues, pulls, calls, failing, installations, hooks, access, issue, change, pull };
}
type Step = WorkItem["stage"] | "wait" | "resume" | "reopen" | "approve-spec";
function setup({ labelRepos = "orchard/shop", old }: { labelRepos?: string; old?: Database } = {}) {
  const github = fakeGithub();
  const main = withApp();
  const real = projects(main, undefined);
  let active = 0;
  const counted =
    <A extends unknown[], R>(run: (...args: A) => Promise<R>) =>
    async (...args: A) => {
      active++;
      try {
        return await run(...args);
      } finally {
        active--;
      }
    };
  const board: typeof real = {
    ...real,
    connect: counted(async (id, issues) => {
      const { read, write } = await real.connect(id, issues);
      return { read: counted(read), write: counted(write) };
    }),
  };
  const settings = { GITHUB_WEBHOOK_URL: hook, GITHUB_LABEL_REPOS: labelRepos };
  const connector = githubConnector(main, board, { ...process.env, ...settings });
  const db = old ?? new Database();
  const items = workItems(db, (item) => void connector.moved(shop.id, item.id));
  connector.attach({ id: shop.id, repo: shop.full_name, db, items });
  const find = (number: number) => items.find("https://github.com/orchard/shop/issues/" + number);
  const hub = {
    ...github,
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
      for (let idle = 0; idle < 3; idle = active ? 0 : idle + 1) await Bun.sleep(0);
    },
    async reconcile() {
      setSystemTime(Date.now() + 3600001);
      await connector.tick();
      await hub.done();
    },
    async event(...payloads: object[]) {
      for (const payload of payloads)
        expect((await deliver(hub.send, crypto.randomUUID(), payload)).status).toBe(202);
      await hub.done();
    },
    async act(number: number, change: Change, when?: When) {
      await hub.event(...github.change(number, change, when));
      return hub.state(number);
    },
    item: (number = 5) => find(number)!,
    async move(number: number, ...steps: Step[]) {
      const url = "https://github.com/orchard/shop/issues/" + number;
      const { id } = find(number) ?? items.add({ title: "Fix totals", kind: "fix", issue: url });
      for (const step of steps) {
        const event: WorkItemEvent =
          step === "approve-spec"
            ? { type: step, by: { kind: "human", name: "sam" } }
            : step === "wait" || step === "resume" || step === "reopen"
              ? { type: step, by: foreman }
              : { type: "move", to: step, by: foreman };
        const result = items.apply(items.get(id)!, event, { specRequiredFor: [] });
        if (!("item" in result)) throw Error(JSON.stringify(result));
      }
      await hub.done();
    },
    state(number = 5) {
      const item = find(number);
      return item && (item.waitingOnYou ? item.stage + ", waiting" : item.stage);
    },
    labels: (number = 5) => github.issues.get(number)!.labels,
    writes: () => github.calls.filter((call) => /^(add|remove)/.test(call)),
    history: () =>
      db.query("SELECT * FROM work_item_events ORDER BY id").all() as Record<string, unknown>[],
  };
  return hub;
}
async function started(labels: string[], options?: Parameters<typeof setup>[0]) {
  const hub = await setup(options).ready();
  hub.issue(5, labels);
  await hub.connector.tick();
  await hub.done();
  hub.calls.length = 0;
  return hub;
}

test("a person's ready-for-agent moves a new item to ready, and the same delivery after a restart changes nothing", async () => {
  env({
    GITHUB_WEBHOOK_URL: hook,
    GITHUB_WEBHOOK_SECRET: undefined,
    GITHUB_APP_REPOSITORY: undefined,
    FACTORY_PATH: undefined,
  });
  const dir = mkdtempSync(join(tmpdir(), "github-connector-"));
  undo.push(() => rmSync(dir, { recursive: true }));
  const rows = (query: string) => {
    const db = new Database(join(dir, "factory.sqlite." + shop.id), { create: false });
    const found = db.query(query).all();
    db.close();
    return found;
  };
  const github = fakeGithub();
  const first = serve(withApp(new Database(join(dir, "factory.sqlite"))));
  await first.connected(github.calls);
  github.issue(5);
  const [labeled] = github.change(5, { labels: ["ready-for-agent"] });
  expect((await deliver(first.send, "one", labeled!)).status).toBe(202);
  while (!rows("SELECT * FROM work_item_events").length) await Bun.sleep(5);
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
  expect((await deliver(second.send, "one", labeled!)).status).toBe(202);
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
    result: "rejected",
    reason: "read-only, or not connected yet",
  });
  for (const line of logs)
    for (const text of [secret, "Fix totals"]) expect(line).not.toContain(text);
});

test("without any secret every delivery gets 401, and without the setting there is no route", async () => {
  env({ GITHUB_WEBHOOK_URL: hook, GITHUB_WEBHOOK_SECRET: undefined });
  const open = serve();
  const empty = { "X-Hub-Signature-256": sign(JSON.stringify(queued), "") };
  expect((await deliver(open.send, "one", queued, empty)).status).toBe(401);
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
  expect(reasons.slice(2)).toEqual(Array(4).fill("over 256 KB"));
});

test("a forged delivery that used an id first, and a repository without a factory, block nothing", async () => {
  const hub = await started([]);
  const { send } = hub;
  const [labeled] = hub.change(5, { labels: ["ready-for-agent"] });
  const forged = { "X-Hub-Signature-256": sign("{}") };
  expect((await deliver(send, "one", labeled!, forged)).status).toBe(401);
  const elsewhere = { ...labeled, repository: { id: 78, full_name: "orchard/shop" } };
  expect((await deliver(send, "one", elsewhere)).status).toBe(202);
  await hub.done();
  expect(hub.items.open()).toEqual([]);
  expect((await deliver(send, "one", labeled!)).status).toBe(202);
  await hub.done();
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
    { id: "one", result: "accepted", payload: JSON.stringify(labeled) },
  ]);
  expect((await deliver(send, "", labeled!)).status).toBe(400);
  const headers = { "X-GitHub-Delivery": "two", "X-Hub-Signature-256": sign("{") };
  expect((await send({ method: "POST", body: "{", headers })).status).toBe(400);
  expect(deliveries(hub.main).at(-1)).toMatchObject({ id: "two", reason: "unreadable payload" });
});

test("a delivery is stored together with the issue it names or not at all, and outlives a failed read and a restart", async () => {
  const hub = await started(["ready-for-agent"]);
  await hub.act(5, { closed: "NOT_PLANNED" });
  const [reopened] = hub.change(5, { open: true });
  hub.calls.length = 0;
  hub.db.run(
    "CREATE TRIGGER full BEFORE INSERT ON issue_marks BEGIN SELECT RAISE(ABORT,'disk full'); END",
  );
  expect((await deliver(hub.send, "one", reopened!)).status).toBe(500);
  expect(deliveries(hub.db)).toHaveLength(1);
  hub.db.run("DROP TRIGGER full");
  hub.failing.add("read 5");
  expect((await deliver(hub.send, "one", reopened!)).status).toBe(202);
  await hub.done();
  expect([hub.state(), hub.calls]).toEqual(["cancelled", ["read 5"]]);
  expect(JSON.parse(logs.at(-1)!)).toMatchObject({ request_id: "one", issue: 5 });

  hub.db.run("UPDATE last_reconcile SET at=?", [Date.now() + 1]);
  const restarted = githubConnector(hub.main, hub.board, { GITHUB_WEBHOOK_URL: hook });
  restarted.attach({ id: shop.id, repo: shop.full_name, db: hub.db, items: hub.items });
  await restarted.tick();
  expect(JSON.parse(logs.at(-1)!)).toMatchObject({ request_id: "one", issue: 5 });
  hub.failing.clear();
  setSystemTime(Date.now() + 3600001);
  hub.calls.length = 0;
  await restarted.tick();
  expect([hub.state(), hub.calls]).toEqual(["inbox", [...pass, "read 5"]]);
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
  const hub = await started([], { labelRepos: "" });
  const labels = (...labels: string[]) => hub.act(5, { labels });
  expect(await labels("bug")).toBeUndefined();
  expect(await hub.act(5, { closed: "COMPLETED" })).toBeUndefined();
  expect(await hub.act(5, { open: true })).toBeUndefined();
  expect(hub.calls).toEqual([]);
  expect(await labels("bug", "agent-working")).toBe("building");
  expect(hub.history().map((row) => row.toStage)).toEqual(["ready", "building"]);
  expect(await labels("agent-working", "ci-wait")).toBe("ci-wait");
  expect(await labels("needs-info")).toBe("ci-wait, waiting");
  expect(await labels()).toBe("ci-wait, waiting");
  expect(await labels("ready-for-agent")).toBe("ready");

  expect(await hub.act(5, { closed: "COMPLETED" })).toBe("ready");
  expect(await labels("agent-working")).toBe("ready");
  expect(await hub.act(5, { closed: "NOT_PLANNED" })).toBe("cancelled");
  expect(await labels()).toBe("cancelled");
  expect(await hub.act(5, { open: true })).toBe("inbox");
  expect(await labels("agent-working", "ci-wait")).toBe("ci-wait");

  await hub.event(hub.pull({ branch: "issue-5-totals", who: otherBot }));
  expect(hub.state()).toBe("done");
  expect(hub.item().pr).toBe("https://github.com/orchard/shop/pull/1");
  expect(hub.history().at(-1)).toMatchObject({
    event: "merge",
    fromStage: "ci-wait",
    actor: "agent",
    name: "other-factory[bot]",
  });
  await hub.event(hub.pull({ body: "Release, closes #5" }));
  expect(await labels("bug", "agent-working")).toBe("done");
  hub.change(5, { labels: ["ready-for-agent"] });
  expect(await labels()).toBe("done");
  expect(await labels("ready-for-agent")).toBe("ready");
  expect(hub.item()).toMatchObject({ pr: null, specApprovedBy: null });
  await hub.event(hub.pull({ branch: "issue-6-x" }));
  expect(hub.items.open()).toHaveLength(1);
  expect(hub.writes()).toEqual([]);
  expect(logs.join()).not.toContain("labels.sync");
});

test("an issue gets an item by what it is when read, whoever labelled it", async () => {
  const hub = await started([]);
  const [labeled] = hub.change(5, { labels: ["ready-for-agent"] });
  hub.change(5, { labels: [] });
  await hub.event(labeled!);
  expect(hub.state()).toBeUndefined();
  hub.change(5, { labels: ["ready-for-agent"] });
  hub.change(5, { closed: "COMPLETED" });
  await hub.event(labeled!);
  expect(hub.state()).toBeUndefined();
  hub.issue(6);
  hub.change(6, { labels: ["ready-for-agent"] }, { who: app });
  await hub.reconcile();
  expect(hub.state(6)).toBe("ready");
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
    const hub = await started([], { labelRepos: "" });
    await hub.move(5, ...path);
    expect([path, await hub.act(5, { labels: ["ready-for-agent"] })]).toEqual([path, "ready"]);
  }
});

test("deliveries in any order, doubled, or within one second end where the issue is", async () => {
  for (const sameSecond of [false, true]) {
    const hub = await started([], { labelRepos: "" });
    const changes: Change[] = [
      { labels: ["ready-for-agent"] },
      { labels: ["agent-working"] },
      { closed: "NOT_PLANNED" },
      { open: true },
      { labels: ["agent-working", "ci-wait"] },
    ];
    const payloads = changes.flatMap((change) => hub.change(5, change, { sameSecond }));
    for (const payload of [...payloads.reverse(), payloads[2]!]) {
      await hub.event(payload);
      expect([sameSecond, hub.state()]).toEqual([sameSecond, "ci-wait"]);
    }
    expect(hub.history().map((row) => row.toStage)).toEqual(["ready", "building", "ci-wait"]);
  }
});

test("a move by the factory changes the labels once, and the webhooks that causes change nothing", async () => {
  const hub = await started(["bug", "ready-for-agent"]);
  hub.hooks.onWrite = async (echoes) => {
    for (const echo of echoes)
      expect((await deliver(hub.send, crypto.randomUUID(), echo)).status).toBe(202);
  };
  await hub.move(5, "building");
  expect(hub.calls).toEqual(["read 5", "add agent-working", "remove ready-for-agent"]);
  expect(hub.labels()).toEqual(["bug", "agent-working"]);
  expect(hub.history()).toHaveLength(2);
  expect(deliveries(hub.db)).toMatchObject([
    { action: "labeled", result: "accepted", reason: "the App's own event" },
    { action: "unlabeled", result: "accepted", reason: "the App's own event" },
  ]);
  expect(logs.map((line) => JSON.parse(line)).at(-1)).toMatchObject({
    log: "labels.sync",
    item: hub.item().id,
    added: ["agent-working"],
    removed: ["ready-for-agent"],
  });

  hub.calls.length = 0;
  await hub.move(5, "review");
  expect(hub.calls).toEqual(["read 5"]);
  await hub.move(5, "ci-wait", "wait");
  expect(hub.writes()).toEqual(["add needs-info", "remove agent-working"]);
  await hub.reconcile();
  expect(hub.writes()).toHaveLength(2);
  expect(hub.state()).toBe("ci-wait, waiting");
});

test("only a named repository that is not protected gets a call", async () => {
  for (const [labelRepos, protect, ...calls] of [
    ["", ["orchard/main"]],
    ["orchard/other", ["orchard/main"]],
    ["orchard/shop", ["orchard/shop"]],
    ["orchard/shop", []],
    ["orchard/other, Orchard/Shop", ["orchard/main"], "read 5", "add ready-for-agent"],
  ] as [string, string[], ...string[]][]) {
    const hub = await setup({ labelRepos }).ready(protect);
    hub.issue(5);
    await hub.move(5, "ready");
    expect([labelRepos, protect, ...hub.calls]).toEqual([labelRepos, protect, ...calls]);
  }
});

test("a repository of the main factory takes no delivery and no read, by name or by id", async () => {
  for (const protect of ["Orchard/Shop", "orchard/renamed", undefined]) {
    repositories["orchard/renamed"] = shop.id;
    const hub = await started([]);
    hub.board.protect(protect ? [protect] : []);
    await hub.event(...hub.change(5, { labels: ["ready-for-agent"] }));
    await hub.board.refresh();
    const [labeled] = hub.change(5, { labels: ["agent-working"] });
    expect((await deliver(hub.send, "one", labeled!)).status).toBe(202);
    await hub.reconcile();
    expect([protect, hub.items.open(), hub.calls]).toEqual([protect, [], []]);
    expect(deliveries(hub.main).at(-1)).toMatchObject({
      result: "rejected",
      reason: "read-only, or not connected yet",
      payload: null,
    });
  }
  const hub = await started([]);
  await hub.event(...hub.change(5, { labels: ["ready-for-agent"] }));
  repositories["orchard/main"] = shop.id;
  hub.calls.length = 0;
  await hub.event(...hub.change(5, { labels: ["agent-working"] }));
  expect([hub.state(), hub.calls]).toEqual(["ready", []]);
  expect(logs.at(-1)).toContain("Read-only repository");
  hub.board.protect(["orchard/main"]);
  await hub.board.refresh();
  const accepted = deliveries(hub.db)[0] as { id: string; payload: string };
  await deliver(hub.send, accepted.id, JSON.parse(accepted.payload));
  expect(deliveries(hub.db).at(-1)).toMatchObject({ result: "duplicate" });
});

test("a refresh in progress cannot reconnect a repository that just became protected", async () => {
  const hub = await started([]);
  repositories["orchard/renamed"] = shop.id;
  onLookup = async () => void hub.board.protect(["orchard/renamed"]);
  await hub.board.refresh();
  await hub.event(queued);
  expect(deliveries(hub.main)).toMatchObject([{ result: "rejected" }]);
  expect(deliveries(hub.db)).toEqual([]);
});

test("an issue read in progress cannot move an item after its repository becomes protected", async () => {
  const hub = await started(["ready-for-agent"]);
  hub.hooks.onRead = async () => void hub.board.protect([shop.full_name]);
  expect(await hub.act(5, { labels: ["agent-working"] })).toBe("ready");
});

test("a repository that became protected after the read gets no write", async () => {
  const hub = await started([]);
  hub.hooks.onRead = async () => void (repositories["orchard/main"] = shop.id);
  await hub.move(5, "ready");
  expect(hub.calls).toEqual(["read 5"]);
  expect(logs.at(-1)).toContain("Read-only repository");
});

test("a name that now belongs to another repository is not followed", async () => {
  const hub = await setup().ready();
  hub.issue(5, ["ready-for-agent"]);
  hub.failing.add("same repository");
  await hub.connector.tick();
  expect(hub.calls).toEqual(["merged 0"]);
  expect(hub.items.open()).toEqual([]);
});

test("reconcile checks open items without labels and local reopenings in a read-only repository", async () => {
  const hub = await started(["ready-for-agent"], { labelRepos: "" });
  hub.issue(6, ["ready-for-agent"]);
  hub.issue(7, ["ready-for-agent"]);
  await hub.reconcile();
  hub.change(6, { labels: [] });
  hub.change(7, { closed: "COMPLETED" });
  await hub.reconcile();
  await hub.reconcile();
  await hub.move(5, "building");
  hub.calls.length = 0;
  await hub.reconcile();
  expect(hub.calls).toEqual([...pass, "read 6"]);
  expect([5, 6, 7].map(hub.state)).toEqual(["building", "inbox", "cancelled"]);
  expect([hub.access(), logs]).toEqual(["read", []]);

  hub.pull({ branch: "issue-6-totals" });
  await hub.move(7, "reopen");
  await hub.reconcile();
  expect([5, 6, 7].map(hub.state)).toEqual(["building", "done", "cancelled"]);
});

test("an issue that cannot be written does not stop the others", async () => {
  for (const [labels, step, wanted] of [
    [[], "ready", ["ready-for-agent"]],
    [["ready-for-agent"], "triage", ["agent-working"]],
  ] as [string[], Step, string[]][]) {
    const hub = await started(labels);
    hub.issue(6, labels);
    await hub.reconcile();
    await hub.reconcile();
    hub.failing.add("add needs-info").add("add " + wanted);
    await hub.move(5, "wait");
    await hub.move(6, step);
    hub.failing.delete("add " + wanted);
    await hub.reconcile();
    expect([hub.labels(5), hub.labels(6)]).toEqual([labels, wanted]);
  }
});

test("a renamed repository keeps its items and its merges", async () => {
  const hub = await started(["agent-working"], { labelRepos: "" });
  repositories["orchard/market"] = shop.id;
  hub.installations[0]!.repositories = [{ id: shop.id, full_name: "orchard/market" }];
  hub.pull({ body: "Closes orchard/market#5" });
  await hub.reconcile();
  expect(hub.state()).toBe("done");
});

test("an installation added later, or made again, is found within the hour", async () => {
  const hub = await setup().ready();
  const db = new Database();
  const items = workItems(db);
  hub.connector.attach({ id: barn.id, repo: barn.full_name, db, items });
  hub.issue(5, ["ready-for-agent"]);
  await hub.connector.tick();
  expect([hub.state(), items.open().length]).toEqual(["ready", 0]);
  hub.installations.push({ id: 10, repositories: [barn] });
  await hub.reconcile();
  expect(items.open()).toHaveLength(1);

  hub.installations[0]!.id = 11;
  hub.change(5, { labels: ["agent-working"] });
  await hub.reconcile();
  expect(hub.state()).toBe("building");
});

test("a failed refresh of the installations is tried again after a minute, and then everything is read", async () => {
  const hub = await started([]);
  hub.failing.add("installations");
  await hub.reconcile();
  hub.change(5, { labels: ["ready-for-agent"] });
  const after = async (milliseconds: number) => {
    setSystemTime(Date.now() + milliseconds);
    await hub.connector.tick();
    return [hub.board.installed(shop.id), hub.state()];
  };
  hub.failing.clear();
  expect(await after(30000)).toEqual([undefined, undefined]);
  expect(await after(31000)).toEqual(["orchard/shop", "ready"]);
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

test("the reconcile reads every page and adds each issue once", async () => {
  for (const [count, pages] of [
    [101, ["labelled 0", "labelled 100"]],
    [250, ["labelled 0", "labelled 100", "labelled 200"]],
  ] as const) {
    const hub = await setup().ready();
    for (let number = 1; number <= count; number++) hub.issue(number, ["ready-for-agent"]);
    hub.issue(1000, ["bug"]);
    await hub.connector.tick();
    expect(hub.calls.filter((call) => call.startsWith("labelled"))).toEqual([...pages]);
    expect(hub.items.open()).toHaveLength(count);
    expect(hub.items.open().every((item) => item.stage === "ready")).toBe(true);
    await hub.reconcile();
    expect(hub.history()).toHaveLength(count);
    expect(hub.writes()).toEqual([]);
  }
});

test("a merge behind 250 newer ones is found the first time, and later only what changed is read", async () => {
  const hub = await setup().ready();
  for (const number of [5, 7]) hub.issue(number, ["agent-working"]);
  hub.pull({ branch: "issue-5-totals" });
  for (let i = 0; i < 250; i++) hub.pull({ body: "Closes #6" });
  await hub.connector.tick();
  await hub.done();
  expect([hub.state(), hub.labels()]).toEqual(["done", []]);
  expect([hub.calls.filter((call) => call.startsWith("read")), logs.length]).toEqual([[], 1]);
  await hub.reconcile();
  hub.pull({ body: "Closes #7" });
  await hub.reconcile();
  expect(hub.state(7)).toBe("done");
  await hub.reconcile();
  await hub.reconcile();
  hub.calls.length = 0;
  await hub.reconcile();
  expect(hub.calls).toEqual(pass);
});

test("the reconcile runs at once, then hourly, and never twice at a time", async () => {
  const hub = await setup().ready();
  let running = 0;
  let most = 0;
  hub.hooks.onRead = async () => {
    most = Math.max(most, ++running);
    await Bun.sleep(5);
    running--;
  };
  await Promise.all([hub.connector.tick(), hub.connector.tick()]);
  expect(hub.calls).toEqual(pass);
  await Promise.all([hub.reconcile(), Bun.sleep(8).then(hub.reconcile)]);
  expect(hub.calls).toEqual([...pass, ...pass, ...pass]);
  expect(most).toBe(1);
});

test("drift is repaired toward the side that changed, and toward GitHub when both did", async () => {
  const hub = await setup().ready();
  const numbers = [1, 2, 3, 4, 6, 7];
  for (const number of numbers) hub.issue(number, ["ready-for-agent"]);
  await hub.connector.tick();
  await hub.done();

  for (const number of numbers) hub.failing.add("read " + number);
  for (const number of [2, 3, 6]) await hub.move(number, "building");
  hub.change(1, { labels: ["agent-working"] });
  hub.change(3, { labels: ["ready-for-human"] });
  hub.change(4, { labels: [] });
  hub.change(6, { labels: [] });
  hub.change(7, { labels: ["needs-info", "ready-for-agent"] });
  hub.failing.clear();
  await hub.reconcile();
  expect(numbers.map((number) => [hub.state(number), ...hub.labels(number)])).toEqual([
    ["building", "agent-working"],
    ["building", "agent-working"],
    ["building, waiting", "ready-for-human"],
    ["inbox"],
    ["building"],
    ["ready, waiting", "ready-for-agent", "needs-info"],
  ]);
  const [calls, events] = [hub.writes().length, hub.history().length];
  await hub.reconcile();
  expect([hub.writes().length, hub.history().length]).toEqual([calls, events]);
});

test("a repository label rename changes the agreed labels without an issue event", async () => {
  const hub = await started(["ready-for-agent"]);
  hub.issues.get(5)!.labels = ["backlog"];
  await hub.reconcile();
  expect(hub.state()).toBe("inbox");
  hub.failing.add("read 5");
  await hub.move(5, "ready");
  hub.failing.clear();
  hub.issues.get(5)!.labels = ["agent-working"];
  await hub.reconcile();
  expect([hub.state(), hub.writes()]).toEqual(["building", []]);
});

test("a person with the App's slug can change the stage", async () => {
  const hub = await started(["agent-working"]);
  const who = { type: "User", login: "pluribus-factory" };
  await hub.act(5, { labels: ["ready-for-agent"] }, { who });
  expect(hub.history().at(-1)).toMatchObject({ toStage: "ready", actor: "human", name: who.login });
});

test("a write that failed halfway is finished, not read back as a person's change", async () => {
  for (const [step, labels] of [
    ["ready", ["ready-for-agent"]],
    ["cancelled", []],
  ] as [Step, string[]][]) {
    const hub = await started(["agent-working"]);
    hub.failing.add("remove agent-working");
    await hub.move(5, "ready");
    expect(hub.labels()).toEqual(["agent-working", "ready-for-agent"]);
    if (step !== "ready") await hub.move(5, step);
    hub.failing.clear();
    await hub.reconcile();
    expect([hub.state(), hub.labels()]).toEqual([step, labels]);
    hub.calls.length = 0;
    await hub.reconcile();
    expect(hub.calls).toEqual(pass);
  }
});

test("a webhook during the reconcile counts, although the page read before it is older", async () => {
  const hub = await started(["ready-for-agent"]);
  hub.hooks.onRead = async () => {
    if (hub.calls.at(-1) === "labelled 0")
      hub.change(5, { labels: ["agent-working"] }, { sameSecond: true });
    if (hub.calls.at(-1) !== "changed 0") return;
    for (const payload of hub.change(5, { labels: ["ci-wait"] }, { sameSecond: true }))
      await deliver(hub.send, crypto.randomUUID(), payload);
  };
  await hub.reconcile();
  expect(hub.state()).toBe("ci-wait");
});

test("labels a person changes while Pluribus writes are kept, whenever that happens", async () => {
  const during = {
    "the read": (hub: ReturnType<typeof setup>, run: () => Promise<void>) =>
      (hub.hooks.onRead = run),
    "the first write": (hub: ReturnType<typeof setup>, run: () => Promise<void>) =>
      (hub.hooks.onWrite = run),
    "the check before the second write": (
      hub: ReturnType<typeof setup>,
      run: () => Promise<void>,
    ) => (hub.hooks.onWrite = async () => void (onLookup = run)),
  };
  for (const [when, hookUp] of Object.entries(during)) {
    const hub = await started(["ready-for-agent"]);
    hookUp(hub, async () => {
      hub.hooks.onRead = async () => {};
      hub.hooks.onWrite = async () => {};
      onLookup = async () => {};
      const labels = ["ready-for-agent", "needs-info"];
      for (const payload of hub.change(5, { labels }, { sameSecond: true }))
        await deliver(hub.send, crypto.randomUUID(), payload);
    });
    await hub.move(5, "building");
    const kept = ["ready-for-agent", "needs-info"];
    expect([when, hub.state(), hub.labels()]).toEqual([when, "ready, waiting", kept]);
    await hub.reconcile();
    expect([when, hub.state(), hub.labels()]).toEqual([when, "ready, waiting", kept]);
  }
});

for (const action of ["add", "remove"]) {
  test("a newer factory move stops a pending label " + action + " during authorization", async () => {
    const hub = await started(["ready-for-agent"]);
    const hook = action === "add" ? "onRead" : "onWrite";
    hub.hooks[hook] = async () => {
      hub.hooks[hook] = async () => {};
      onLookup = async () => {
        onLookup = async () => {};
        hub.items.apply(
          hub.item(),
          { type: "move", to: "ready", by: foreman },
          { specRequiredFor: [] },
        );
      };
    };
    await hub.move(5, "building");
    expect(hub.writes()).toEqual(
      action === "add" ? [] : ["add agent-working", "remove agent-working"],
    );
    expect(hub.labels()).toEqual(["ready-for-agent"]);
  });
}

test("an empty label set waits for the reconcile, which alone takes it as an answer", async () => {
  const hub = await started(["ready-for-agent"]);
  expect(await hub.act(5, { labels: [] })).toBe("ready");
  await hub.move(5, "building");
  expect(hub.writes()).toEqual([]);
  await hub.reconcile();
  expect([hub.state(), hub.labels()]).toEqual(["building", []]);
  await hub.act(5, { labels: ["ready-for-agent"] });
  await hub.act(5, { labels: [] });
  await hub.reconcile();
  expect(hub.state()).toBe("inbox");
  await hub.act(5, { labels: ["agent-working"] });
  await hub.act(5, { labels: [] });
  await hub.event(hub.pull({ body: "Closes #5" }));
  expect([hub.state(), hub.writes()]).toEqual(["done", []]);
  await hub.move(5, "reopen", "ready");
  expect([hub.state(), hub.labels()]).toEqual(["ready", ["ready-for-agent"]]);
  hub.change(5, { closed: "COMPLETED" });
  hub.change(5, { open: true });
  expect(await hub.act(5, { labels: [] })).toBe("inbox");
  await hub.move(5, "ready");
  expect([hub.state(), hub.labels()]).toEqual(["ready", ["ready-for-agent"]]);
});

test("an item whose issue closed ends as done with its merged PR, or as cancelled", async () => {
  const hub = await setup().ready();
  const cases: [Pull[], string, string?][] = [
    [[{ merged: false, closes: 1 }, { closes: 1 }], "done"],
    [[{ branch: "issue-2-totals" }], "done"],
    [[{ body: "Closes #3" }, { body: "Closes #3" }], "done"],
    [[], "cancelled"],
    [[{ body: "See #5" }], "cancelled"],
    [[{ merged: false, body: "Closes #6" }], "cancelled"],
    [[{ branch: "issue-7-x", repo: "orchard/other" }], "cancelled"],
    [[{ body: "Closes #8" }], "cancelled", "NOT_PLANNED"],
    [[{ body: "Closes #9" }], "cancelled", "DUPLICATE"],
  ];
  cases.forEach((_, i) => hub.issue(i + 1, ["agent-working"]));
  hub.issue(20, ["agent-working"]);
  await hub.connector.tick();
  await hub.done();
  cases.forEach(([pulls, , closed = "COMPLETED"], i) => {
    for (const pull of pulls) hub.pull(pull);
    hub.change(i + 1, { closed });
  });
  await hub.reconcile();
  const numbers = cases.map((_, i) => i + 1);
  expect(numbers.map(hub.state)).toEqual(cases.map(([, stage]) => stage));
  expect(numbers.flatMap(hub.labels)).toEqual([]);
  expect([1, 3].map((number) => hub.item(number).pr?.split("/").at(-1))).toEqual(["2", "5"]);
  expect(hub.state(20)).toBe("building");
});

test("an issue closed as completed keeps its item until its merge or the reconcile", async () => {
  const hub = await started(["agent-working"]);
  await hub.act(5, { closed: "COMPLETED" });
  await hub.move(5, "ready");
  expect([hub.state(), hub.labels()]).toEqual(["ready", ["ready-for-agent"]]);
  await hub.reconcile();
  expect([hub.state(), hub.labels()]).toEqual(["cancelled", []]);
  expect(hub.history().at(-1)).toMatchObject({ actor: "system", name: "github reconcile" });
  await hub.reconcile();
  await hub.reconcile();
  await hub.move(5, "reopen");
  await hub.reconcile();
  expect(hub.state()).toBe("cancelled");
});

test("a reopened issue starts over without its approval, however late that is noticed", async () => {
  for (const heard of ["at once", "after a newer label", "by the reconcile"])
    for (const [labels, stage] of [
      [[], "inbox"],
      [["agent-working"], "building"],
    ] as const) {
      const hub = await started([], { labelRepos: "" });
      await hub.move(5, "ready", "triage", "spec", "approve-spec", "building", "wait");
      await hub.act(5, { closed: "COMPLETED" });
      const [reopened] = hub.change(5, { open: true });
      if (heard === "at once") await hub.event(reopened!);
      const labelled = hub.change(5, { labels: [...labels] });
      if (heard !== "by the reconcile") await hub.event(...labelled, reopened!);
      else await hub.reconcile();
      const item = hub.item();
      expect([heard, item.stage, item.specApprovedBy, item.waitingOnYou]).toEqual([
        heard,
        stage,
        null,
        false,
      ]);
    }
});

test("reopening resets the previous merge even if the issue has already closed again", async () => {
  const hub = await started([], { labelRepos: "" });
  await hub.move(5, "ready", "triage", "spec", "approve-spec", "building");
  await hub.event(hub.pull({ body: "Closes #5" }));
  await hub.act(5, { closed: "COMPLETED" });
  expect(hub.item()).toMatchObject({ stage: "done", specApprovedBy: "sam" });
  hub.change(5, { open: true });
  hub.change(5, { closed: "COMPLETED" }, { sameSecond: true });
  await hub.reconcile();
  expect(hub.item()).toMatchObject({ stage: "cancelled", specApprovedBy: null, pr: null });
});

test("a stale issue page cannot consume a newer merge ahead of a label", async () => {
  const hub = await started(["agent-working"], { labelRepos: "" });
  hub.hooks.onRead = async () => {
    if (hub.calls.at(-1) !== "changed 0") return;
    hub.hooks.onRead = async () => {};
    const events = hub.change(5, { labels: ["agent-working", "ci-wait"] });
    for (const payload of [...events, hub.pull({ branch: "issue-5-test" })])
      await deliver(hub.send, crypto.randomUUID(), payload);
  };
  await hub.reconcile();
  await hub.reconcile();
  expect(hub.state()).toBe("done");
});

test("a label in the merge second cannot revive a merge already applied", async () => {
  const hub = await started(["agent-working"], { labelRepos: "" });
  await hub.event(hub.pull({ body: "Closes #5" }));
  await hub.act(5, { labels: ["ci-wait"] }, { sameSecond: true });
  expect(hub.state()).toBe("done");
});

test("an old label removal and a reopening survive several pages of unrelated activity", async () => {
  const hub = await started(["ready-for-agent"], { labelRepos: "" });
  hub.issue(6, ["agent-working"]);
  await hub.reconcile();
  hub.change(5, { labels: [] });
  hub.change(6, { closed: "COMPLETED" });
  hub.change(6, { open: true });
  hub.change(6, { labels: [] });
  for (const number of [5, 6])
    for (let i = 0; i < 210; i++) hub.change(number, { labels: i % 2 ? [] : ["bug"] });
  await hub.reconcile();
  expect([hub.state(), hub.state(6)]).toEqual(["inbox", "inbox"]);
  expect(hub.history().filter(({ event }) => event === "reopen")).toHaveLength(1);
  hub.calls.length = 0;
  await hub.reconcile();
  expect(hub.calls).toEqual([...pass, "read 5", "read 6"]);
});

test("untracked closed and unlabelled issues need no extra pages of history", async () => {
  const hub = await setup().ready();
  for (const number of [5, 6]) {
    hub.issue(number);
    for (let i = 0; i < 110; i++) hub.change(number, { labels: i % 2 ? [] : ["bug"] });
  }
  hub.change(6, { labels: ["ready-for-agent"], closed: "COMPLETED" });
  await hub.connector.tick();
  expect(hub.calls).toEqual(pass);
  expect(hub.items.open()).toEqual([]);
});

test("a failed history page leaves a lost reopening available on the next pass", async () => {
  const hub = await started(["ready-for-agent"]);
  await hub.act(5, { closed: "NOT_PLANNED" });
  hub.change(5, { open: true });
  for (let i = 0; i < 110; i++) hub.change(5, { labels: i % 2 ? [] : ["bug"] });
  setSystemTime(Date.now() + 7200000);
  hub.failing.add("read 5");
  await hub.reconcile();
  expect(hub.state()).toBe("cancelled");
  hub.failing.clear();
  await hub.reconcile();
  expect(hub.state()).toBe("inbox");
});

test("a label on a closed issue cannot take credit for the cancellation", async () => {
  const hub = await started(["agent-working"], { labelRepos: "" });
  hub.change(5, { closed: "NOT_PLANNED" });
  await hub.act(5, { labels: ["agent-working", "needs-info"] }, { who: otherBot });
  expect(hub.history().at(-1)).toMatchObject({ toStage: "cancelled", actor: "human", name: "sam" });
});

test("a merge between scans corrects a missing merge but leaves a local cancellation alone", async () => {
  const hub = await started(["agent-working"]);
  hub.issue(6, ["agent-working"]);
  await hub.reconcile();
  await hub.move(6, "cancelled");
  hub.hooks.onRead = async () => {
    if (hub.calls.at(-1) !== "merged 0") return;
    hub.hooks.onRead = async () => {};
    for (const n of [5, 6]) {
      hub.pull({ branch: "issue-" + n + "-totals", who: app });
      hub.change(n, { closed: "COMPLETED" }, { who: app });
    }
  };
  await hub.reconcile();
  await hub.reconcile();
  expect([hub.state(), hub.item().pr, hub.state(6)]).toEqual([
    "done",
    "https://github.com/orchard/shop/pull/1",
    "cancelled",
  ]);
});

test("a merge before the item existed does not restart it on late delivery", async () => {
  const hub = await started([]);
  const old = hub.pull({ branch: "issue-5-previous" });
  await hub.act(5, { labels: ["ready-for-agent"] });
  for (let i = 0; i < 110; i++)
    hub.change(5, { labels: i % 2 ? ["ready-for-agent"] : ["ready-for-agent", "bug"] });
  await hub.act(5, { labels: ["ready-for-agent", "bug"] });
  await hub.event(old);
  expect(hub.history().map((row) => row.toStage)).toEqual(["ready"]);
});

test("a label starts a clean round regardless of when the previous merge arrives", async () => {
  for (const heard of ["before", "after", "together"]) {
    const hub = await started([], { labelRepos: "" });
    await hub.move(5, "ready", "triage", "spec", "approve-spec", "building");
    await hub.act(5, { labels: ["agent-working"] });
    const merged = hub.pull({ branch: "issue-5-totals" });
    if (heard === "before") await hub.event(merged);
    const labelled = hub.change(5, { labels: ["needs-info"] });
    if (heard === "after") await hub.event(...labelled, merged);
    await hub.reconcile();
    expect([heard, hub.state(), hub.item().pr, hub.item().specApprovedBy]).toEqual([
      heard,
      "inbox, waiting",
      null,
      null,
    ]);
  }
});

test("a round started by a label counts even if it closed before the next read", async () => {
  const hub = await started(["agent-working"], { labelRepos: "" });
  await hub.event(hub.pull({ branch: "issue-5-totals" }));
  hub.change(5, { labels: ["ready-for-agent"] });
  hub.change(5, { closed: "COMPLETED" });
  await hub.reconcile();
  expect(hub.item()).toMatchObject({ stage: "cancelled", pr: null });
});

test("distinct rounds keep the latest PR and only an approval from the current round", async () => {
  for (const closed of [true, false]) {
    const hub = await started([]);
    await hub.move(5, "ready", "triage", "spec", "approve-spec", "building");
    const first = hub.pull({ branch: "issue-5-first" });
    await hub.act(5, { labels: ["ready-for-agent"] });
    const second = hub.pull({ branch: "issue-5-second" });
    if (closed) hub.change(5, { closed: "COMPLETED" });
    await hub.event(second);
    await hub.event(first);
    await hub.reconcile();
    expect([hub.state(), hub.item().pr, hub.item().specApprovedBy]).toEqual([
      "done",
      "https://github.com/orchard/shop/pull/2",
      null,
    ]);
    if (closed) continue;
    await hub.move(5, "reopen", "ready", "triage", "spec", "approve-spec", "building");
    await hub.act(5, { labels: ["needs-info"] });
    expect([hub.state(), hub.item().specApprovedBy]).toEqual(["building, waiting", "sam"]);
  }
});

test("a merge counts once, and only for the round it ended", async () => {
  const hub = await started(["agent-working"]);
  hub.pull({ body: "Closes #5", who: app });
  await hub.move(5, "ci-wait");
  expect(hub.writes()).toEqual(["add ci-wait"]);
  await hub.reconcile();
  expect([hub.state(), hub.labels()]).toEqual(["done", []]);
  hub.pull({ body: "Release, closes #5", closes: 5 });
  await hub.reconcile();
  await hub.move(5, "reopen", "ready");
  await hub.reconcile();
  expect([hub.state(), hub.labels()]).toEqual(["ready", ["ready-for-agent"]]);

  const late = hub.pull({ branch: "issue-5-totals" });
  await hub.act(5, { labels: ["ready-for-agent", "ci-wait"] });
  await hub.event(late);
  await hub.reconcile();
  expect(hub.state()).toBe("ci-wait");
  hub.change(5, { closed: "COMPLETED" });
  await hub.reconcile();
  expect(hub.state()).toBe("cancelled");
});

test("a merge in the same second as a label ends the item, and an event GitHub no longer lists does not bring it back", async () => {
  const hub = await started(["ready-for-agent"], { labelRepos: "" });
  await hub.act(5, { labels: ["agent-working"] });
  hub.change(5, { labels: ["agent-working", "ci-wait"] });
  await hub.event(hub.pull({ body: "Closes #5" }, { sameSecond: true }));
  expect(hub.state()).toBe("done");
  await hub.reconcile();
  hub.issues.get(5)!.events.pop();
  await hub.reconcile();
  expect(hub.state()).toBe("done");
});

test("what follows a merge in the same second wins, and a label on the closed issue does not hide it", async () => {
  const sameSecond = true;
  for (const [change, when, heard, stage] of [
    [{ closed: "NOT_PLANNED" }, { sameSecond }, true, "cancelled"],
    [{ closed: "NOT_PLANNED" }, { sameSecond }, false, "cancelled"],
    [{ open: true }, { sameSecond }, true, "building"],
    [{ open: true }, { sameSecond }, false, "building"],
    [{ labels: ["agent-working", "ready-for-human"] }, {}, false, "done"],
  ] as [Change, When, boolean, string][]) {
    const hub = await started(["agent-working"], { labelRepos: "" });
    const merged = hub.pull({ closes: 5 });
    const closed = hub.change(5, { closed: "COMPLETED" }, { sameSecond });
    if (heard) await hub.event(merged, ...closed);
    if (heard) expect(hub.state()).toBe("done");
    hub.change(5, change, when);
    await hub.reconcile();
    expect([change, heard, hub.state()]).toEqual([change, heard, stage]);
  }
});

test("a finished item is found again when the delivery that changed its issue was lost", async () => {
  const hub = await started(["agent-working"]);
  await hub.act(5, { closed: "NOT_PLANNED" });
  await hub.reconcile();
  hub.change(5, { open: true });
  hub.issues.get(5)!.updated -= 1800000;
  await hub.reconcile();
  expect(hub.state()).toBe("inbox");
  await hub.event(hub.pull({ body: "Closes #5" }));
  expect(hub.state()).toBe("done");
  hub.change(5, { closed: "NOT_PLANNED" });
  await hub.reconcile();
  expect(hub.state()).toBe("cancelled");
});

test("an answer older than the webhook is asked for again, then left for the next reconcile", async () => {
  const hub = await started(["ready-for-agent"]);
  const before = hub.issues.get(5)!;
  const [labeled] = hub.change(5, { labels: ["ready-for-agent", "ci-wait"] });
  const after = hub.issues.get(5)!;
  const stale = { ...before, labels: ["ready-for-agent"], updated: before.updated - 1000 };
  hub.issues.set(5, stale);
  await hub.event(labeled!);
  expect([hub.calls, hub.state()]).toEqual([Array(5).fill("read 5"), "ready"]);
  expect(logs.at(-1)).toContain("older issue");
  hub.issues.set(5, after);
  await hub.reconcile();
  expect(hub.state()).toBe("ci-wait");
});

test("a database from before the connector opens with its items", async () => {
  const old = new Database();
  old.run(
    "CREATE TABLE work_items(id INTEGER PRIMARY KEY,title TEXT,kind TEXT,issue TEXT UNIQUE COLLATE NOCASE,stage TEXT,waitingOnYou INTEGER DEFAULT 0,specApprovedBy TEXT,pr TEXT,version INTEGER DEFAULT 1,updated TEXT)",
  );
  old.run(
    "INSERT INTO work_items VALUES(1,'Fix totals','fix','https://github.com/Orchard/Shop/issues/5','building',0,NULL,NULL,3,'2026-12-31T00:00:00.000Z')",
  );
  const hub = await started([], { old });
  expect(hub.items.open()).toMatchObject([{ id: 1, title: "Fix totals", stage: "building" }]);
  expect(hub.labels()).toEqual(["agent-working"]);
  await hub.move(5, "wait");
  expect(hub.labels()).toEqual(["needs-info"]);
});

test("the running server reconciles on its refresh, and an item that moved gets its labels even when the first try fails", async () => {
  env({
    GITHUB_WEBHOOK_URL: hook,
    GITHUB_WEBHOOK_SECRET: undefined,
    GITHUB_LABEL_REPOS: "Orchard/Shop",
    GITHUB_APP_REPOSITORY: undefined,
    FACTORY_PATH: undefined,
  });
  const github = fakeGithub();
  github.issue(5, ["agent-working"]);
  const { connected, send } = serve(withApp());
  await connected(github.calls);
  github.failing.add("remove agent-working");
  github.hooks.onRead = async () => {
    github.hooks.onRead = async () => github.failing.clear();
  };
  const merged = github.pull({ body: "Closes #5" });
  expect((await deliver(send, "one", merged)).status).toBe(202);
  while (github.issues.get(5)!.labels.length) await Bun.sleep(5);
  expect(github.calls).toEqual([...pass, "read 5", "read 5", "remove agent-working"]);
});
