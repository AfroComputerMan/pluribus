import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { detail, readFactory } from "./github-factory";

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
          id: "sample-comment",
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
      data: {
        repository: {
          open: { nodes: [issue, { ...issue, number: 3, comments: { nodes: [] } }] },
          closed: { nodes: [] },
        },
      },
    });
  };
  const snapshot = await readFactory("sample", db, read, "/nonexistent");
  expect(snapshot.runs[0]).toMatchObject({
    waiting: "My pick: Blue",
    questionId: "sample-comment",
    events: [
      {
        stage: "Needs info",
        text: "Which color?\n**My pick:** Blue",
        gate: true,
        at: "2026-01-01T00:00:00Z",
      },
    ],
    waitingSince: "2026-01-01T00:00:00Z",
    note: "Which color?\n**My pick:** Blue",
    noteAt: "2026-01-01T00:00:00Z",
    issue: "https://github.com/sample/example/issues/4",
  });
  expect(snapshot.runs[1]?.parked).toBe(true);
  expect(snapshot.runs[1]?.waiting).toBeUndefined();
  for (const value of ["", null]) {
    db.run("UPDATE source_cache SET updated=0");
    const next = await readFactory(
      "sample",
      db,
      async (tool) => {
        if (tool !== "gh") return read(tool);
        if (value === null) throw Error("unavailable");
        return value;
      },
      "/nonexistent",
    );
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
          commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
          comments: {
            nodes: [
              {
                createdAt: "2026-01-01T09:00:00Z",
                body: "## Review — Round 4\nReviewer: sample model\nReviewed head: abc\nVERDICT: APPROVE\nNo issues found.",
                author: { login: "sample-factory-agent" },
              },
              {
                createdAt: "2026-01-01T09:05:00Z",
                body: "<!-- factory:assumptions -->",
                author: { login: "sample-factory-agent" },
              },
              { createdAt: "2026-01-01T09:06:00Z", body: "Thanks", author: { login: "reader" } },
            ],
          },
          body: '<!-- agent-run {"agents":[{"name":"main","costUsd":1,"turns":8,"models":["sample-model"]},{"name":"review"}]} -->',
        },
      ],
    },
  };
  const db = new Database();
  const read = async (tool: string, ...args: string[]) => {
    if (tool === "git") return "git@github.com:sample/example.git";
    if (tool === "t3") return "[]";
    return JSON.stringify({
      data: {
        repository: {
          open: { nodes: [] },
          closed: { nodes: args.some((a) => a.startsWith("since=")) ? [] : [closed] },
        },
      },
    });
  };
  const result = await readFactory("sample", db, read, "/nonexistent");
  db.run("UPDATE source_cache SET updated=0");
  const refresh = await readFactory("sample", db, read, "/nonexistent");
  expect(refresh.runs).toEqual(result.runs);
  expect(result.runs[0]).toMatchObject({
    hours: 1.5,
    stage: "Merged",
    turns: 8,
    model: "sample-model",
    rounds: 1,
    cost: undefined,
    pr: "https://github.com/sample/example/pull/6",
    checks: "https://github.com/sample/example/pull/6/checks",
    ci: "SUCCESS",
    branch: "issue-5-sample",
    note: "VERDICT: APPROVE",
    noteAt: "2026-01-01T09:00:00Z",
  });
  expect(result.runs[0]?.events[1]).toMatchObject({ stage: "Review", duration: 1800 });
  expect(result.runs[0]?.events[0]?.text).toBe("An agent claimed the issue.");
});

test("merged details keep request, verdicts and thread messages without fetching twice", async () => {
  const db = new Database();
  const run = {
    id: "3",
    title: "Test",
    stage: "Merged",
    merged: "2026-01-01T10:00:00Z",
    issue: "https://github.com/sample/example/issues/3",
    pr: "https://github.com/sample/example/pull/4",
    thread: "https://app.t3.codes/threads/example/test",
    events: [],
  };
  let reads = 0;
  const read = async (tool: string) => {
    reads++;
    if (tool === "t3")
      return JSON.stringify({
        messages: [{ role: "assistant", text: "Done", timestamp: "2026-01-01T09:30:00Z" }],
      });
    return JSON.stringify({
      data: {
        repository: {
          issue: { body: "Request", createdAt: "2026-01-01T08:00:00Z", comments: { nodes: [] } },
          pullRequest: {
            comments: { nodes: [{ body: "VERDICT: APPROVE", createdAt: "2026-01-01T09:00:00Z" }] },
          },
        },
      },
    });
  };
  const first = await detail("sample", db, run, read);
  expect(first.events.map((e) => e.text)).toEqual(["Request", "VERDICT: APPROVE", "Done"]);
  expect(first.events.at(-1)?.at).toBe("2026-01-01T09:30:00Z");
  expect(await detail("sample", db, run, read)).toEqual(first);
  expect(reads).toBe(2);
});

test("only an issue's own branch counts as a factory merge, even without a recorded claim", async () => {
  const issue = (number: number, claimed: boolean, headRefName: string) => ({
    number,
    title: "Sample",
    labels: { nodes: [] },
    timelineItems: {
      nodes: claimed
        ? [{ label: { name: "agent-working" }, createdAt: "2026-01-01T08:00:00Z" }]
        : [],
    },
    comments: { nodes: [] },
    closedByPullRequestsReferences: {
      nodes: [
        {
          number: number + 10,
          headRefName,
          mergedAt: "2026-01-01T09:30:00Z",
          body: "",
          comments: { nodes: [] },
        },
      ],
    },
  });
  const closed = {
    nodes: [
      issue(1, true, "dependabot/npm/sample"),
      issue(2, true, "issue-21-other"),
      issue(3, false, "team/issue-3-sample"),
    ],
  };
  const result = await readFactory(
    "sample",
    new Database(),
    async (tool) => {
      if (tool === "git") return "git@github.com:sample/example.git";
      if (tool === "t3") return "[]";
      return JSON.stringify({ data: { repository: { open: { nodes: [] }, closed } } });
    },
    "/nonexistent",
  );
  expect(result.runs.map((r) => r.id)).toEqual(["3"]);
  expect(result.runs[0]?.hours).toBeUndefined();
  const calls: string[] = [];
  const repository = {
    databaseId: 42,
    open: { nodes: [] },
    closed: {
      nodes: closed.nodes.map((row) => ({ ...row, updatedAt: new Date().toISOString() })),
      pageInfo: { hasNextPage: true, endCursor: "more" },
    },
  };
  const remote = await readFactory(
    { repo: "sample/example", id: 42 },
    new Database(),
    async (tool) => {
      calls.push(tool);
      return JSON.stringify({ data: { repository } });
    },
  );
  expect(calls).toEqual(["gh"]);
  expect(remote.warning).toContain("Loading older merges");
  expect(remote.runs.map((r) => r.id)).toEqual(["1", "2", "3"]);
  const changed = await readFactory({ repo: "sample/example", id: 43 }, new Database(), async () =>
    JSON.stringify({ data: { repository } }),
  );
  expect(changed.runs).toEqual([]);
  expect(changed.warning).toContain("GitHub");
});
