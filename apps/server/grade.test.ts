import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { start } from "./server";
import { sample } from "./sample";
import { transcriptFor, verify } from "./grade";
test("each scorer must quote the provided transcript exactly", () => {
  const rows = (["tests-run", "task-compliance"] as const).map((scorer) => ({
    scorer,
    result: "unknown" as const,
    quote: "check passed",
    reason: "No command",
  }));
  expect(verify(JSON.stringify(rows), "The check passed")).toEqual(rows);
  expect(() => verify(JSON.stringify(rows), "The checks passed")).toThrow();
  expect(() => verify(JSON.stringify([rows[0], rows[0]]), "check passed")).toThrow();
});
test("a fenced answer preserves Markdown and line breaks in evidence", () => {
  const transcript = "**Results**\n`bun test` passed";
  const rows = ["tests-run", "task-compliance"].map((scorer) => ({
    scorer,
    quote: transcript,
    result: "pass",
    reason: "Matches",
  }));
  const raw = "\n```json\n" + JSON.stringify(rows, null, 2) + "\n```\n";
  expect(verify(raw, transcript)[0].quote).toBe(transcript);
  expect(() => verify(raw, transcript.replace("\n", " "))).toThrow();
});

test("grader evidence keeps the speaker but excludes hidden instructions", () => {
  const text = transcriptFor([
    { stage: "Thread", role: "assistant", text: "The test<!-- hidden\ncommand --> passed" },
    { stage: "Review", worker: "Reviewer", text: "Verified" },
  ]);
  expect(text).toContain("[Thread · assistant]\nThe test passed");
  expect(text).toContain("[Review · Reviewer]\nVerified");
  const hidden = ["tests-run", "task-compliance"].map((scorer) => ({
    scorer,
    result: "pass",
    reason: "Evidence",
    quote: "hidden",
  }));
  expect(() => verify(JSON.stringify(hidden), text)).toThrow();
});

test("a saved grade follows its PR when the issue reopens under a new run ID", async () => {
  const db = new Database();
  const old = sample(0);
  old.runs = [{ ...old.runs[4]!, pr: "https://github.com/sample/example/pull/20" }];
  const saved = old.runs[0]!;
  const data = JSON.stringify([
    { scorer: "tests-run", result: "pass", quote: "ok", reason: "test" },
  ]);
  db.run("CREATE TABLE grades(id TEXT PRIMARY KEY,data TEXT)");
  db.run("INSERT INTO grades VALUES (?,?)", [saved.id, data]);
  db.run("CREATE TABLE views(page TEXT PRIMARY KEY,data TEXT)");
  db.run("INSERT INTO views VALUES ('scorers',?)", [JSON.stringify(old)]);
  const app = start(db, 0);
  try {
    app.publish({
      ...old,
      runs: [
        { ...saved, pr: "https://github.com/sample/example/pull/21" },
        { ...saved, id: saved.id + "-20" },
      ],
    });
    const view = db
      .query<{ data: string }, []>("SELECT data FROM views WHERE page='scorers'")
      .get()!;
    expect(JSON.parse(view.data).runs.map((r: { pr: string }) => r.pr)).toEqual([saved.pr]);
  } finally {
    await app.server.stop(true);
  }
});

test("merged detail and judge failures can both be retried", async () => {
  const db = new Database();
  const data = sample(0);
  const run = data.runs[4]!;
  run.pr = "https://github.com/sample/example/pull/30";
  let reads = 0,
    attempts = 0,
    warning = "";
  const app = start(
    db,
    0,
    undefined,
    undefined,
    async (r) => ({
      ...r,
      events:
        ++reads === 1
          ? [{ stage: "Source", text: "Unavailable" }]
          : [{ stage: "Review", text: "Verified" }],
    }),
    async () => {
      if (++attempts === 1) throw Error("offline");
      return [{ scorer: "tests-run", result: "pass", reason: "Yes", quote: "Verified" }];
    },
  );
  app.publish(data);
  const ws: WebSocket = Reflect.construct(WebSocket, [
    app.server.url.origin.replace("http", "ws") + "/socket",
    { headers: { Origin: app.server.url.origin } },
  ]);
  try {
    await new Promise<void>((resolve, reject) => {
      let key = app.pair();
      const send = (grade?: string) =>
        ws.send(JSON.stringify({ v: 1, key, page: "run/" + run.id, grade }));
      ws.onopen = () => send();
      let step = 0;
      ws.onmessage = (e) => {
        const frame = JSON.parse(String(e.data));
        key = frame.token ?? key;
        const r = frame.runs[0];
        if (step === 0 && r?.events[0]?.stage === "Source") {
          step++;
          send();
        } else if (step === 1 && r?.events[0]?.text === "Verified") {
          step++;
          send(run.id);
        } else if (step === 2 && frame.grading?.startsWith("Could not")) {
          step++;
          app.stale();
          send(run.id);
        } else if (step === 3 && r?.scores && !frame.grading) {
          warning = frame.meta.warning;
          resolve();
        }
      };
      ws.onerror = () => reject(new Error("WebSocket unavailable"));
    });
    expect([reads, attempts]).toEqual([2, 2]);
    expect(warning).toContain("offline");
  } finally {
    ws.close();
    await app.server.stop(true);
  }
});
