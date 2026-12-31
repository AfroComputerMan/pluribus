import { z } from "zod";
import type { WorkItem } from "../../packages/protocol";
import { mergeable, moves, type AuthenticatedActor, type WorkItemEvent } from "./work-item";

type Stage = WorkItem["stage"];
type State = Pick<WorkItem, "stage" | "waitingOnYou">;
export type Change =
  | {
      kind: "labels";
      number: number;
      title: string;
      labels: string[];
      at: number;
      touched: boolean;
      reopened: boolean;
      started: number;
    }
  | { kind: "cancel"; number: number; at: number }
  | { kind: "merge"; issues: number[]; pr: string; at: number }
  | { kind: "none"; reason: string };

export const factoryLabels = [
  "ready-for-agent",
  "agent-working",
  "ci-wait",
  "needs-info",
  "ready-for-human",
];
export const onlyFactory = (labels: { name: string }[]) =>
  factoryLabels.filter((name) => labels.some((label) => label.name === name));

const stageLabels: Record<Stage, string[]> = {
  inbox: [],
  ready: ["ready-for-agent"],
  triage: ["agent-working"],
  spec: ["agent-working"],
  building: ["agent-working"],
  "ci-wait": ["agent-working", "ci-wait"],
  review: ["agent-working"],
  done: [],
  cancelled: [],
};
export function labelsFor({ stage, waitingOnYou }: State, current: string[]) {
  if (!waitingOnYou) return stageLabels[stage];
  return [current.includes("ready-for-human") ? "ready-for-human" : "needs-info"];
}

function route(from: Stage, to: "ready" | "building" | "ci-wait"): Stage[] {
  if (from === to) return [];
  if (moves[from].includes(to)) return [to];
  const via = from === "inbox" ? "ready" : "building";
  return [via, ...route(via, to)];
}
function stagesFrom(stage: Stage, labels: string[]): Stage[] {
  if (labels.includes("ci-wait")) return route(stage, "ci-wait");
  if (labels.includes("agent-working"))
    return stageLabels[stage].join() === "agent-working" ? [] : route(stage, "building");
  if (labels.includes("ready-for-agent")) return route(stage, "ready");
  return !labels.length && stage === "ready" ? ["inbox"] : [];
}
const move =
  (by: AuthenticatedActor) =>
  (to: Stage): WorkItemEvent => ({ type: "move", to, by });

export function stepsFrom(
  { stage, waitingOnYou }: State,
  labels: string[],
  by: AuthenticatedActor,
): WorkItemEvent[] {
  const steps = stagesFrom(stage, labels).map(move(by));
  const waiting = labels.includes("needs-info") || labels.includes("ready-for-human");
  if (waiting !== waitingOnYou) steps.push({ type: waiting ? "wait" : "resume", by });
  return steps;
}
export function stepsToMerge(stage: Stage, pr: string, by: AuthenticatedActor): WorkItemEvent[] {
  const steps = mergeable.includes(stage) ? [] : route(stage, "building").map(move(by));
  return [...steps, { type: "merge", pr, by }];
}

export function issuesNamed(branch: string, body: string, repo: string) {
  const own = branch.match(/(?:^|\/)issue-(\d+)-[^/]*$/)?.[1];
  const text = body.replace(/<!--[\s\S]*?-->|```[\s\S]*?```|`[^`\n]*`/g, "");
  const closing =
    /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/|([\w.-]+\/[\w.-]+)?#)(\d+)\b/gi;
  const named = [...text.matchAll(closing)]
    .filter(([, url, short]) => (url ?? short ?? repo).toLowerCase() === repo.toLowerCase())
    .map((match) => match[3]);
  return [...new Set([...(own ? [own] : []), ...named].map(Number))];
}

export const envelope = z
  .object({
    action: z.string().nullish(),
    repository: z.object({ id: z.number(), full_name: z.string() }).nullish(),
    sender: z.object({ login: z.string(), type: z.string() }).nullish(),
  })
  .passthrough();
const issueEvent = z.object({
  label: z.object({ name: z.string() }).nullish(),
  issue: z.object({
    number: z.number(),
    title: z.string(),
    state: z.string(),
    state_reason: z.string().nullish(),
    updated_at: z.string(),
    labels: z.array(z.object({ name: z.string() })),
  }),
});
const pullEvent = z.object({
  pull_request: z.object({
    html_url: z.string(),
    merged_at: z.string().nullable(),
    body: z.string().nullish(),
    head: z.object({ ref: z.string() }),
  }),
});

export function changeFrom(
  event: string,
  payload: z.infer<typeof envelope>,
  self: string | undefined,
): Change {
  const { action, sender, repository } = payload;
  const none = (reason: string): Change => ({ kind: "none", reason });
  if (self && sender?.login === self) return none("the App's own event");
  if (event === "issues" && action === "closed") {
    const { issue } = issueEvent.parse(payload);
    return ["not_planned", "duplicate"].includes(issue.state_reason ?? "")
      ? { kind: "cancel", number: issue.number, at: Date.parse(issue.updated_at) }
      : none("a completed issue waits for its merge or the reconcile");
  }
  if (event === "issues" && ["labeled", "unlabeled", "reopened"].includes(action ?? "")) {
    const { issue, label } = issueEvent.parse(payload);
    const { number, title } = issue;
    const labels = onlyFactory(issue.labels);
    const reopened = action === "reopened";
    if (issue.state !== "open") return none("the issue is closed");
    if (!labels.length && !reopened) return none("no factory label");
    const at = Date.parse(issue.updated_at);
    const touched = reopened || factoryLabels.includes(label?.name ?? "");
    const started = touched && action !== "unlabeled" ? at : 0;
    return { kind: "labels", number, title, labels, at, touched, reopened, started };
  }
  if (event === "pull_request" && action === "closed") {
    const { html_url, merged_at, body, head } = pullEvent.parse(payload).pull_request;
    if (!merged_at) return none("closed without a merge");
    const issues = issuesNamed(head.ref, body ?? "", repository?.full_name ?? "");
    return issues.length
      ? { kind: "merge", issues, pr: html_url, at: Date.parse(merged_at) }
      : none("names no issue");
  }
  return none("not used yet");
}
