import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { start } from "./server";

const secret = "made-up secret";
const shop = { id: 77, full_name: "orchard/shop" };
const human = { login: "sam", type: "User" };
let dir: string;
let undo: (() => void)[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "github-connector-"));
  const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
    throw Error("No command runs in these tests");
  });
  undo = [() => spawn.mockRestore(), () => rmSync(dir, { recursive: true })];
});
afterEach(() => {
  for (const step of undo) step();
});
function env(settings: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(settings)) {
    const old = process.env[name];
    undo.unshift(() => (old === undefined ? delete process.env[name] : (process.env[name] = old)));
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}
function serve() {
  const db = new Database(join(dir, "factory.sqlite"));
  db.run("PRAGMA synchronous=OFF");
  db.run(
    "CREATE TABLE IF NOT EXISTS factories(id INTEGER PRIMARY KEY, name TEXT, repo TEXT UNIQUE COLLATE NOCASE)",
  );
  db.run("INSERT OR IGNORE INTO factories VALUES(?,'Shop',?)", [shop.id, shop.full_name]);
  const app = start(db, 0);
  const stop = () => app.server.stop(true);
  undo.unshift(stop);
  return { stop, url: app.server.url.origin + "/webhooks/github" };
}
const shopDb = () => new Database(join(dir, "factory.sqlite." + shop.id), { create: false });
const rows = (query: string) => {
  const db = shopDb();
  const found = db.query(query).all();
  db.close();
  return found;
};
const sign = (body: string | Uint8Array, key = secret) =>
  "sha256=" + createHmac("sha256", key).update(body).digest("hex");
const labeled = (label: string, labels = [label], changes = {}) => ({
  action: "labeled",
  label: { name: label },
  issue: {
    number: 5,
    title: "Fix totals",
    state: "open",
    state_reason: null,
    updated_at: "2026-12-31T10:00:00Z",
    labels: labels.map((name) => ({ name })),
    ...changes,
  },
  repository: shop,
  sender: human,
});
const deliver = (url: string, id: string, payload: object, headers = {}) => {
  const body = JSON.stringify(payload);
  return fetch(url, {
    method: "POST",
    body,
    headers: {
      "X-GitHub-Delivery": id,
      "X-GitHub-Event": "issues",
      "X-Hub-Signature-256": sign(body),
      ...headers,
    },
  });
};

test("a person's ready-for-agent moves a new item to ready, and the same delivery after a restart changes nothing", async () => {
  env({
    GITHUB_WEBHOOK_URL: "https://hooks.example/webhooks/github",
    GITHUB_WEBHOOK_SECRET: secret,
  });
  const first = serve();
  expect((await deliver(first.url, "one", labeled("ready-for-agent"))).status).toBe(202);
  await first.stop();
  const items = rows("SELECT * FROM work_items");
  expect(items).toMatchObject([
    { title: "Fix totals", kind: "fix", stage: "ready", version: 2, waitingOnYou: 0 },
  ]);
  const events = rows("SELECT * FROM work_item_events");
  expect(events).toMatchObject([
    { event: "move", fromStage: "inbox", toStage: "ready", actor: "human", name: "sam" },
  ]);

  const second = serve();
  expect((await deliver(second.url, "one", labeled("ready-for-agent"))).status).toBe(202);
  await second.stop();
  expect(rows("SELECT * FROM work_items")).toEqual(items);
  expect(rows("SELECT * FROM work_item_events")).toEqual(events);
}, 60000);
