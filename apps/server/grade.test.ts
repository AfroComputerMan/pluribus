import { test, expect } from "bun:test";
import { verify } from "./grade";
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
