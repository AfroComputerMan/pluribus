import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { workItemRuns } from "./run-store";
import { workItems } from "./work-item-store";

const run = { item: 1, driver: "t3", agent: "engineer", branch: "plu/1-fix-totals" };

test("the database keeps an item to one run that has not ended", () => {
  const runs = workItemRuns(new Database());
  const first = runs.add(run);
  expect(() => runs.add(run)).toThrow("UNIQUE");
  runs.add({ ...run, item: 2 });
  runs.end(first.id);
  expect(runs.add(run).id).toBe(3);
  runs.end(3);
  expect(runs.open(1)).toBeNull();
});

test("a database from before runs opens with its items", () => {
  const db = new Database();
  const items = workItems(db);
  const item = items.add({ title: "Fix totals", kind: "fix", issue: null });
  workItemRuns(db).add({ ...run, item: item.id });
  expect(items.open()).toEqual([item]);
});
