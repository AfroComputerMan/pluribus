import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { projects } from "./projects";
test("project tasks stay local by default and record transitions across restarts", async () => {
  const db = new Database();
  const board = projects(db);
  await board.perform({ kind: "project", repo: "", name: "Orchard" });
  await board.perform({
    kind: "task",
    github: false,
    project: 1,
    title: "Confirm totals",
    description: "Review tax",
  });
  await board.perform({ kind: "update", id: 1, status: "Review", text: "Ready for checks" });
  await expect(
    board.perform({
      kind: "task",
      github: true,
      project: 1,
      title: "Stale consent",
      description: "",
    }),
  ).rejects.toThrow();
  const saved = projects(db).view(true).tasks[0];
  expect(saved.status).toBe("Review");
  expect(saved.updates.at(-1)?.text).toContain("Ready for checks");
  expect(saved.issue).toBeUndefined();
  await expect(board.perform({ kind: "mode", project: 1, github: true })).rejects.toThrow();
});

test("a manual board move survives source refresh without rewriting the live stage", async () => {
  const db = new Database();
  const board = projects(db);
  const live = {
    id: "7",
    title: "Receipt",
    stage: "Engineering",
    events: [],
    branch: "issue-7-receipt",
    ci: "PENDING",
  };
  await board.perform({ kind: "project", repo: "", name: "Shop" });
  await board.perform({
    kind: "task",
    github: false,
    project: 1,
    title: "Receipt followup",
    description: "",
  });
  await board.perform({ kind: "link", id: 1, run: live.id });
  await board.perform({ kind: "move", run: live.id, status: "Done" });
  const reopened = projects(db);
  const tasks = reopened.view(true).tasks;
  expect(tasks[0].run).toEqual(live.id);
  expect(reopened.cards([{ ...live, ci: "SUCCESS" }], tasks)?.[0]).toMatchObject({
    status: "Done",
    stage: "Engineering",
    ci: "SUCCESS",
    branch: live.branch,
  });
  await reopened.perform({ kind: "move", run: live.id, status: "Auto" });
  expect(reopened.cards([live], tasks)?.[0].status).toBe("In progress");
  await reopened.perform({ kind: "link", id: 1, run: "" });
  expect(reopened.view(true).tasks[0].run).toBeUndefined();
});
