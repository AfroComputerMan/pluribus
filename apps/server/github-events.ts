import { z } from "zod";
import type { WorkItem } from "../../packages/protocol";
import { mergeable, moves, type AuthenticatedActor, type WorkItemEvent } from "./work-item";

type Stage = WorkItem["stage"];
type State = Pick<WorkItem, "stage" | "waitingOnYou">;
export type Merge = { pr: string; at: number; by: AuthenticatedActor };
export type Happening = {
  id: string;
  __typename: "LabeledEvent" | "UnlabeledEvent" | "ClosedEvent" | "ReopenedEvent";
  createdAt: string;
  actor: { __typename: string; login: string } | null;
  label?: { name: string };
};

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
  issue: z.object({
    number: z.number(),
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
export const actor = (type: string | undefined, name: string): AuthenticatedActor => ({
  kind: type === "User" ? "human" : "agent",
  name,
});

export function issuesToRead(
  event: string,
  payload: z.infer<typeof envelope>,
  self: string | undefined,
): { issues: number[]; at: number; labelled: boolean; merge?: Merge } | { none: string } {
  const { action, sender, repository } = payload;
  if (sender?.type === "Bot" && sender.login === self) return { none: "the App's own event" };
  const changes = ["labeled", "unlabeled", "closed", "reopened"];
  if (event === "issues" && changes.includes(action ?? "")) {
    const { number, updated_at, labels } = issueEvent.parse(payload).issue;
    const labelled = onlyFactory(labels).length > 0;
    return { issues: [number], at: Date.parse(updated_at), labelled };
  }
  if (event === "pull_request" && action === "closed") {
    const { html_url, merged_at, body, head } = pullEvent.parse(payload).pull_request;
    if (!merged_at) return { none: "closed without a merge" };
    const issues = issuesNamed(head.ref, body ?? "", repository?.full_name ?? "");
    const by = actor(sender?.type, sender?.login ?? "github");
    const merge = { pr: html_url, at: Date.parse(merged_at), by };
    return { issues, at: 0, labelled: false, merge };
  }
  return { none: "not used yet" };
}

export function newsSince(
  timeline: Happening[],
  { last, lastAt, labels }: { last: string | null; lastAt: number; labels?: string | null },
  self: string,
) {
  type Change = { at: number; fresh: boolean; by?: AuthenticatedActor };
  let reopened: Change | undefined;
  let closed: Change | undefined;
  let added: Change | undefined;
  let changed: Change | undefined;
  let newest: Happening | undefined;
  const expected = labels == null ? undefined : new Set(labels.split(",").filter(Boolean));
  const used = timeline.findIndex(({ id }) => id === last);
  let open = timeline.find(({ label }) => !label)?.__typename !== "ReopenedEvent";
  for (const [index, event] of timeline.entries()) {
    const { __typename, createdAt, label, actor: who } = event;
    const at = Date.parse(createdAt);
    const fresh = used < 0 ? at > lastAt : index > used;
    if (fresh) newest = event;
    const change = { at, fresh, by: who ? actor(who.__typename, who.login) : undefined };
    if (__typename === "ReopenedEvent") {
      reopened = change;
      changed = undefined;
      open = true;
    } else if (__typename === "ClosedEvent") {
      closed = change;
      open = false;
    } else if (label && factoryLabels.includes(label.name)) {
      if (who?.__typename === "Bot" && who.login === self) {
        if (!fresh) continue;
        if (__typename === "LabeledEvent") expected?.add(label.name);
        else expected?.delete(label.name);
      } else if (open) {
        changed = change;
        if (__typename === "LabeledEvent") added = change;
      }
    }
  }
  return { newest, reopened, closed, added, changed, expected };
}
