import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projects } from "./projects";
import type { WorkItemEvent } from "./work-item";
import { workItems } from "./work-item-store";

const dir = mkdtempSync(join(tmpdir(), "work-items-"));
afterAll(() => rmSync(dir, { recursive: true }));
function open(file: string) {
  const db = new Database(join(dir, file));
  db.run("PRAGMA synchronous=OFF");
  return db;
}
const policy = { specRequiredFor: ["feature"] };
const issue = "https://github.com/orchard/shop/issues/5";
const move = (to: "ready" | "triage" | "spec" | "building"): WorkItemEvent => ({
  type: "move",
  to,
  by: { kind: "agent", name: "foreman" },
});
const history = (db: Database) => db.query("SELECT * FROM work_item_events ORDER BY id").all();

test("a transition and its event row survive a restart, and a rejection writes nothing", () => {
  const db = open("restart");
  const store = workItems(db);
  let item = store.add({ title: "Export receipts", kind: "feature", issue });
  expect(item).toMatchObject({ stage: "inbox", version: 1, issue, waitingOnYou: false });
  const events: WorkItemEvent[] = [
    move("ready"),
    move("triage"),
    move("spec"),
    { type: "approve-spec", by: { kind: "human", name: "Sam" } },
  ];
  for (const event of events) {
    const result = store.apply(item, event, policy);
    if (!("item" in result)) throw Error(JSON.stringify(result));
    item = result.item;
  }
  expect(store.apply(item, move("spec"), policy)).toHaveProperty("rejected");
  db.close();

  const reopened = open("restart");
  expect(workItems(reopened).open()).toEqual([item]);
  expect(item).toMatchObject({ stage: "spec", version: 5, specApprovedBy: "Sam" });
  expect(history(reopened)).toHaveLength(4);
  expect(history(reopened).at(-1)).toEqual({
    id: 4,
    item: item.id,
    event: "approve-spec",
    fromStage: "spec",
    toStage: "spec",
    actor: "human",
    name: "Sam",
    at: item.updated,
  });
});

test("when two callers start from the same version, one wins and the other writes nothing", () => {
  const [first, second] = [open("race"), open("race")];
  const [a, b] = [workItems(first), workItems(second)];
  const seen = a.add({ title: "Fix totals", kind: "fix", issue: null });
  expect(a.apply(seen, move("ready"), policy)).toHaveProperty("item");
  const wait: WorkItemEvent = { type: "wait", by: { kind: "agent", name: "engineer" } };
  expect(b.apply(seen, wait, policy)).toEqual({ conflict: true });
  expect(history(second)).toHaveLength(1);
  expect(b.open()).toMatchObject([{ stage: "ready", version: 2, waitingOnYou: false }]);
});

test("a change is reported after its transaction, so what the listener does cannot undo it", async () => {
  const db = new Database();
  const during: boolean[] = [];
  const store = workItems(db, () => during.push(db.inTransaction));
  db.transaction(() => {
    const item = store.add({ title: "Fix totals", kind: "fix", issue });
    store.apply(item, move("ready"), policy);
  })();
  await Bun.sleep(0);
  expect(during).toEqual([false, false]);
});

test("one item per issue, and any number of requests without one", () => {
  const store = workItems(new Database());
  const request = { title: "Fix totals", kind: "fix" as const, issue: null };
  store.add(request);
  store.add(request);
  store.add({ ...request, issue });
  expect(() => store.add({ ...request, issue: issue.replace("orchard", "Orchard") })).toThrow();
  expect(() => store.add({ ...request, issue: "orchard/shop#5" })).toThrow();
  expect(store.open()).toHaveLength(3);
});

test("a finished item leaves the open list", () => {
  const store = workItems(new Database());
  const item = store.add({ title: "Fix totals", kind: "fix", issue: null });
  store.apply(item, { type: "move", to: "cancelled", by: { kind: "human", name: "Sam" } }, policy);
  expect(store.open()).toEqual([]);
});

test("a database from before work items keeps its tasks", async () => {
  const db = open("upgrade");
  const board = projects(db);
  await board.perform({ kind: "project", repo: "", name: "Orchard" });
  const task = { github: false, project: 1, title: "Confirm totals", description: "" };
  await board.perform({ kind: "task", ...task });
  const before = board.view(true);
  db.close();
  const reopened = open("upgrade");
  workItems(reopened).add({ title: "Fix totals", kind: "fix", issue: null });
  expect(before.tasks).toHaveLength(1);
  expect(projects(reopened).view(true)).toEqual(before);
});
