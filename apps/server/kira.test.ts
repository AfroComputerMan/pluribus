import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { kira } from "./kira";

test("an empty or failed source keeps the last handover and warns", async () => {
  const db = new Database();
  const issue = {
    number: 4,
    title: "Check the sample",
    labels: { nodes: [{ name: "needs-info" }] },
    timelineItems: { nodes: [] },
    closedByPullRequestsReferences: { nodes: [] },
    comments: {
      nodes: [
        {
          body: "Which color?\n**My pick:** Blue\n<!-- factory:handover -->",
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    },
  };
  const read = async (tool: string) => {
    if (tool === "git") return "https://github.com/sample/example.git";
    if (tool === "t3") return "[]";
    return JSON.stringify({
      data: { repository: { open: { nodes: [issue] }, closed: { nodes: [] } } },
    });
  };
  const snapshot = await kira("sample", db, read);
  expect(snapshot.runs[0]).toMatchObject({
    waiting: "My pick: Blue",
    issue: "https://github.com/sample/example/issues/4",
  });
  for (const value of ["", null]) {
    db.run("UPDATE kira_cache SET updated=0");
    const next = await kira("sample", db, async (tool) => {
      if (tool !== "gh") return read(tool);
      if (value === null) throw Error("unavailable");
      return value;
    });
    expect(next.runs).toEqual(snapshot.runs);
    expect(next.warning).toContain("GitHub");
  }
});

test("an unpriced worker keeps the merge, without reporting partial spend", async () => {
  const closed = {
    number: 5,
    title: "Update the sample",
    labels: { nodes: [] },
    timelineItems: {
      nodes: [{ label: { name: "agent-working" }, createdAt: "2026-01-01T08:00:00Z" }],
    },
    comments: { nodes: [] },
    closedByPullRequestsReferences: {
      nodes: [
        {
          number: 6,
          headRefName: "issue-5-sample",
          mergedAt: "2026-01-01T09:30:00Z",
          comments: { nodes: [] },
          body: '<!-- agent-run {"agents":[{"name":"main","costUsd":1,"turns":8},{"name":"review"}]} -->',
        },
      ],
    },
  };
  const result = await kira("sample", new Database(), async (tool) => {
    if (tool === "git") return "git@github.com:sample/example.git";
    if (tool === "t3") return "[]";
    return JSON.stringify({
      data: { repository: { open: { nodes: [] }, closed: { nodes: [closed] } } },
    });
  });
  expect(result.runs[0]).toMatchObject({
    hours: 1.5,
    stage: "Merged",
    turns: 8,
    cost: undefined,
    pr: "https://github.com/sample/example/pull/6",
  });
  expect(result.runs[0]?.events[0]?.text).toBe("An agent claimed the issue.");
});
