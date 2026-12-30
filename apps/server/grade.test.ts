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
