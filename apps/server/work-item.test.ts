import { expect, test } from "bun:test";
import type { WorkItem } from "../../packages/protocol";
import { transition, type AuthenticatedActor, type WorkItemEvent } from "./work-item";

const human: AuthenticatedActor = { kind: "human", name: "Sam" };
const agent: AuthenticatedActor = { kind: "agent", name: "engineer" };
const policy = { specRequiredFor: ["feature"] };
const item = (changes: Partial<WorkItem> = {}): WorkItem => ({
  id: 1,
  title: "Export receipts",
  kind: "feature",
  issue: null,
  stage: "triage",
  waitingOnYou: false,
  specApprovedBy: null,
  pr: null,
  version: 1,
  updated: "2026-12-31T00:00:00.000Z",
  ...changes,
});
function accept(from: WorkItem, event: WorkItemEvent, rules = policy) {
  const result = transition(from, event, rules);
  if ("rejected" in result) throw Error(result.rejected);
  return result.item;
}
const build: WorkItemEvent = { type: "move", to: "building", by: agent };

test("a feature enters building only with a spec a person approved, when the policy asks for one", () => {
  expect(transition(item(), build, policy)).toEqual({ rejected: expect.stringContaining("spec") });
  const spec = accept(item(), { type: "move", to: "spec", by: agent });
  expect(transition(spec, build, policy)).toEqual({ rejected: expect.stringContaining("spec") });
  const approved = accept(spec, { type: "approve-spec", by: human });
  expect(accept(approved, build)).toMatchObject({ stage: "building", specApprovedBy: "Sam" });
  expect(accept(item({ kind: "fix" }), build).stage).toBe("building");
  expect(accept(item(), build, { specRequiredFor: [] }).stage).toBe("building");
});
