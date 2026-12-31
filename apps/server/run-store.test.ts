import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { workItemRuns } from "./run-store";
import { workItems } from "./work-item-store";

const run = { item: 1, driver: "t3", agent: "engineer", branch: "plu/1-fix-totals" };

test("the database keeps an item to one run that has not ended", () => {
  const db = new Database();
  const runs = workItemRuns(db);
  const first = runs.reserve(run);
  expect(first).toMatchObject({ id: 1, thread: null, started: null });
  expect(runs.reserve({ ...run, agent: "reviewer" })).toEqual(first);
  const second = "INSERT INTO work_item_runs(item) VALUES(1)";
  expect(() => db.run(second)).toThrow("UNIQUE");
  runs.reserve({ ...run, item: 2 });
  expect(runs.launching(1, "engineer")).toBe(true);
  runs.launched(1, "mcp:1");
  db.run("UPDATE work_item_runs SET started='2026-01-01'");
  expect(runs.launching(1, "engineer")).toBe(false);
  runs.end(first.id);
  expect(runs.reserve(run).id).toBe(3);
  runs.end(3);
  expect(runs.open(1)).toBeNull();
});

test("a database from before runs opens with its items", () => {
  const db = new Database();
  const items = workItems(db);
  const item = items.add({ title: "Fix totals", kind: "fix", issue: null });
  workItemRuns(db).reserve({ ...run, item: item.id });
  expect(items.open()).toEqual([item]);
});
