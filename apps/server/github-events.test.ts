import { expect, test } from "bun:test";
import { workItemStages, type WorkItem } from "../../packages/protocol";
import { changeFrom, issuesNamed, labelsFor, stepsFrom, stepsToMerge } from "./github-events";
import { transition, type AuthenticatedActor } from "./work-item";

type Stage = WorkItem["stage"];
const by: AuthenticatedActor = { kind: "human", name: "sam" };
const pr = "https://github.com/orchard/shop/pull/7";
const open: Stage[] = workItemStages.filter((stage) => stage !== "done" && stage !== "cancelled");
const item = (stage: Stage, waitingOnYou = false): WorkItem => ({
  id: 1,
  title: "Export receipts",
  kind: "feature",
  issue: null,
  stage,
  waitingOnYou,
  specApprovedBy: null,
  pr: null,
  version: 1,
  updated: "2026-12-31T00:00:00.000Z",
});
function walk(from: WorkItem, steps: ReturnType<typeof stepsFrom>) {
  return steps.reduce((now, step) => {
    const result = transition(now, step, { specRequiredFor: [] });
    if ("rejected" in result) throw Error(result.rejected);
    return result.item;
  }, from);
}

test("every stage has its labels, and a waiting item has one label alone", () => {
  expect(Object.fromEntries(workItemStages.map((s) => [s, labelsFor(item(s), [])]))).toEqual({
    inbox: [],
    ready: ["ready-for-agent"],
    triage: ["agent-working"],
    spec: ["agent-working"],
    building: ["agent-working"],
    "ci-wait": ["agent-working", "ci-wait"],
    review: ["agent-working"],
    done: [],
    cancelled: [],
  });
  for (const stage of open) {
    expect(labelsFor(item(stage, true), ["agent-working"])).toEqual(["needs-info"]);
    expect(labelsFor(item(stage, true), ["ready-for-human"])).toEqual(["ready-for-human"]);
  }
});

test("reading back the labels Pluribus wrote changes nothing", () => {
  for (const stage of workItemStages)
    for (const waiting of open.includes(stage) ? [false, true] : [false]) {
      const written = labelsFor(item(stage, waiting), []);
      expect([stage, waiting, stepsFrom(item(stage, waiting), written, by)]).toEqual([
        stage,
        waiting,
        [],
      ]);
    }
});

test("labels take an item from every open stage to theirs by legal moves", () => {
  const same = ["triage", "spec", "building", "review"];
  for (const stage of open)
    for (const waiting of [false, true]) {
      const read = (...labels: string[]) => {
        const { stage: to, waitingOnYou } = walk(
          item(stage, waiting),
          stepsFrom(item(stage, waiting), labels, by),
        );
        return [to, waitingOnYou];
      };
      const working = same.includes(stage) ? stage : "building";
      expect(read("ready-for-agent")).toEqual(["ready", false]);
      expect(read("agent-working")).toEqual([working, false]);
      expect(read("ready-for-agent", "agent-working")).toEqual([working, false]);
      expect(read("ci-wait")).toEqual(["ci-wait", false]);
      expect(read("ready-for-agent", "agent-working", "ci-wait")).toEqual(["ci-wait", false]);
      expect(read("needs-info")).toEqual([stage, true]);
      expect(read("ready-for-human")).toEqual([stage, true]);
      expect(read("ready-for-agent", "needs-info")).toEqual(["ready", true]);
      expect(read()).toEqual([stage === "ready" ? "inbox" : stage, false]);
      expect(walk(item(stage, waiting), stepsToMerge(stage, pr, by))).toMatchObject({
        stage: "done",
        pr,
      });
    }
  expect(stepsFrom(item("inbox"), ["ci-wait"], by)).toEqual([
    { type: "move", to: "ready", by },
    { type: "move", to: "building", by },
    { type: "move", to: "ci-wait", by },
  ]);
});

const issue = {
  number: 5,
  title: "Export receipts",
  state: "open",
  state_reason: null as string | null,
  updated_at: "2026-12-31T10:00:00Z",
  labels: [{ name: "bug" }, { name: "agent-working" }, { name: "ready-for-agent" }],
};
const at = Date.parse(issue.updated_at);
const envelope = {
  repository: { id: 77, full_name: "orchard/shop" },
  sender: { login: "sam", type: "User" },
};
const pull = {
  html_url: pr,
  merged_at: issue.updated_at,
  body: "Closes #8",
  head: { ref: "issue-5-export" },
};

test("each GitHub event becomes its change, and everything else is stored without one", () => {
  const labels = ["ready-for-agent", "agent-working"];
  const read = {
    kind: "labels",
    number: 5,
    title: issue.title,
    labels,
    at,
    touched: false,
    reopened: false,
    started: 0,
  };
  const label = { name: "agent-working" };
  const closed = { ...issue, state: "closed" };
  const none = { kind: "none", reason: expect.any(String) };
  const cases: [string, string, object, object][] = [
    ["issues", "labeled", { issue, label }, { ...read, touched: true, started: at }],
    ["issues", "labeled", { issue, label: { name: "bug" } }, read],
    ["issues", "unlabeled", { issue, label }, { ...read, touched: true }],
    ["issues", "labeled", { issue: { ...issue, labels: [{ name: "bug" }] }, label }, none],
    ["issues", "unlabeled", { issue: { ...issue, labels: [] }, label }, none],
    ["issues", "labeled", { issue: closed, label }, none],
    [
      "issues",
      "closed",
      { issue: { ...closed, state_reason: "not_planned" } },
      { kind: "cancel", number: 5, at },
    ],
    [
      "issues",
      "closed",
      { issue: { ...closed, state_reason: "duplicate" } },
      { kind: "cancel", number: 5, at },
    ],
    ["issues", "closed", { issue: { ...closed, state_reason: "completed" } }, none],
    ["issues", "closed", { issue: closed }, none],
    ["issues", "reopened", { issue }, { ...read, touched: true, reopened: true, started: at }],
    [
      "issues",
      "reopened",
      { issue: { ...issue, labels: [] } },
      { ...read, labels: [], touched: true, reopened: true, started: at },
    ],
    ["issues", "opened", { issue }, none],
    ["pull_request", "closed", { pull_request: pull }, { kind: "merge", issues: [5, 8], pr, at }],
    ["pull_request", "closed", { pull_request: { ...pull, merged_at: null } }, none],
    [
      "pull_request",
      "closed",
      { pull_request: { ...pull, body: null, head: { ref: "tidy" } } },
      none,
    ],
    ["pull_request", "opened", { pull_request: { ...pull, merged_at: null } }, none],
    ["issue_comment", "created", { issue }, none],
    ["pull_request_review", "submitted", { pull_request: { html_url: pr } }, none],
    ["check_suite", "completed", {}, none],
    ["workflow_run", "completed", {}, none],
    ["something_new", "happened", {}, none],
  ];
  for (const [event, action, payload, change] of cases)
    expect([
      event,
      action,
      changeFrom(event, { action, ...envelope, ...payload }, undefined),
    ]).toEqual([event, action, change] as never);
});

test("an event the App itself caused is ignored", () => {
  const sender = { login: "pluribus-factory[bot]", type: "Bot" };
  const payload = { ...envelope, action: "labeled", issue, label: { name: "ci-wait" } };
  const from = (self: string) => changeFrom("issues", { ...payload, sender }, self).kind;
  expect(from("pluribus-factory[bot]")).toBe("none");
  expect(from("other-factory[bot]")).toBe("labels");
});

test("a pull request names an issue by its branch or a closing word", () => {
  const named = (branch: string, body = "") => issuesNamed(branch, body, "orchard/shop");
  expect(named("issue-5-export")).toEqual([5]);
  expect(named("sam/issue-5-export", "Fixes #5")).toEqual([5]);
  for (const branch of ["issue-5", "issue-51x", "old-issue-5-x", "issue-5-a/b"])
    expect([branch, named(branch)]).toEqual([branch, []]);
  expect(named("x", "close #1 closes: #2, CLOSED #3\nfix #4 fixes #5 fixed #6")).toEqual([
    1, 2, 3, 4, 5, 6,
  ]);
  expect(named("x", "resolve #7 resolves #8 resolved #9")).toEqual([7, 8, 9]);
  expect(
    named("x", "Closes Orchard/Shop#5, fixes https://github.com/orchard/shop/issues/6"),
  ).toEqual([5, 6]);
  for (const body of [
    "Closes other/shop#5",
    "Fixes https://github.com/other/shop/issues/5",
    "See #5",
    "discloses #5",
    "Closes #5a",
    "<!-- Closes #5 -->",
    "Write `Closes #5` in the body",
    "```\nCloses #5\n```",
  ])
    expect([body, named("x", body)]).toEqual([body, []]);
});
