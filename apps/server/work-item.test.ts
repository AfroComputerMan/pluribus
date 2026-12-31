import { expect, test } from "bun:test";
import { workItemStages, type WorkItem } from "../../packages/protocol";
import { transition, type AuthenticatedActor, type WorkItemEvent } from "./work-item";

const human: AuthenticatedActor = { kind: "human", name: "Sam" };
const agent: AuthenticatedActor = { kind: "agent", name: "engineer" };
const pr = "https://github.com/orchard/shop/pull/7";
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

test("each stage accepts only its own events and gives a reason for every other one", () => {
  const events: Record<string, WorkItemEvent> = {
    ...Object.fromEntries(
      workItemStages.map((to) => [to, { type: "move", to, by: agent } satisfies WorkItemEvent]),
    ),
    approve: { type: "approve-spec", by: human },
    "agent approves": { type: "approve-spec", by: agent },
    "system approves": { type: "approve-spec", by: { kind: "system", name: "scheduler" } },
    merge: { type: "merge", pr, by: { kind: "system", name: "merge gate" } },
    wait: { type: "wait", by: agent },
    resume: { type: "resume", by: human },
    reopen: { type: "reopen", by: human },
  };
  const accepted: Record<WorkItem["stage"], string[]> = {
    inbox: ["ready", "cancelled", "wait", "resume"],
    ready: ["inbox", "triage", "building", "cancelled", "wait", "resume"],
    triage: ["ready", "spec", "building", "cancelled", "wait", "resume"],
    spec: ["ready", "triage", "building", "cancelled", "approve", "wait", "resume"],
    building: ["ready", "ci-wait", "review", "cancelled", "merge", "wait", "resume"],
    "ci-wait": ["ready", "building", "review", "cancelled", "merge", "wait", "resume"],
    review: ["ready", "building", "ci-wait", "cancelled", "merge", "wait", "resume"],
    done: ["reopen"],
    cancelled: ["reopen"],
  };
  for (const stage of workItemStages) {
    const passed = Object.entries(events).filter(([, event]) => {
      const result = transition(item({ kind: "fix", stage }), event, policy);
      if ("rejected" in result) expect(result.rejected).not.toBe("");
      return "item" in result;
    });
    expect([stage, passed.map(([name]) => name).sort()]).toEqual([stage, accepted[stage].sort()]);
  }
});

test("an approval holds through building and ends when the item goes back to triage or spec", () => {
  const spec = item({ stage: "spec", specApprovedBy: "Sam" });
  const back = accept(accept(spec, build), { type: "move", to: "ready", by: agent });
  expect(accept(back, build).stage).toBe("building");
  const triage = accept(back, { type: "move", to: "triage", by: agent });
  expect(transition(triage, build, policy)).toHaveProperty("rejected");
  const again = item({ specApprovedBy: "Sam" });
  expect(accept(again, { type: "move", to: "spec", by: agent }).specApprovedBy).toBeNull();
});

test("done needs the merged PR and keeps it, and an event without its author is refused", () => {
  const review = item({ stage: "review" });
  expect(accept(review, { type: "merge", pr, by: agent })).toMatchObject({ stage: "done", pr });
  for (const event of [
    { type: "merge", pr: "", by: agent },
    { type: "move", to: "done", by: human },
  ] satisfies WorkItemEvent[])
    expect(transition(review, event, policy)).toEqual({
      rejected: expect.stringContaining("merged PR"),
    });
  const unnamed: WorkItemEvent = { type: "approve-spec", by: { kind: "human", name: " " } };
  expect(transition(item({ stage: "spec" }), unnamed, policy)).toHaveProperty("rejected");
});

test("reopening a finished item starts it over in the inbox", () => {
  const finished = { specApprovedBy: "Sam", pr, title: "Export receipts" };
  for (const stage of ["done", "cancelled"] as const)
    expect(accept(item({ stage, ...finished }), { type: "reopen", by: human })).toEqual(
      item({ stage: "inbox" }),
    );
});

test("waiting on you stays through a move, and ends on resume, done and cancelled", () => {
  const waiting = accept(item({ stage: "building" }), { type: "wait", by: agent });
  expect(waiting).toMatchObject({ stage: "building", waitingOnYou: true });
  const review = accept(waiting, { type: "move", to: "review", by: agent });
  expect(review.waitingOnYou).toBe(true);
  for (const event of [
    { type: "resume", by: human },
    { type: "merge", pr, by: agent },
    { type: "move", to: "cancelled", by: human },
  ] satisfies WorkItemEvent[])
    expect(accept(review, event).waitingOnYou).toBe(false);
});
