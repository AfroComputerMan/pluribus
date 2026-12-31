import { web, type WorkItem } from "../../packages/protocol";

type Stage = WorkItem["stage"];
export type AuthenticatedActor = { kind: "human" | "agent" | "system"; name: string };
export type WorkItemEvent = { by: AuthenticatedActor } & (
  | { type: "move"; to: Stage }
  | { type: "approve-spec" }
  | { type: "merge"; pr: string }
  | { type: "wait" }
  | { type: "resume" }
);
export type Policy = { specRequiredFor: string[] };

const moves: Record<Stage, Stage[]> = {
  inbox: ["ready", "cancelled"],
  ready: ["triage", "building", "cancelled"],
  triage: ["ready", "spec", "building", "cancelled"],
  spec: ["triage", "building", "cancelled"],
  building: ["ready", "ci-wait", "review", "cancelled"],
  "ci-wait": ["building", "review", "cancelled"],
  review: ["building", "ci-wait", "cancelled"],
  done: [],
  cancelled: [],
};
const mergeable: Stage[] = ["building", "ci-wait", "review"];

export function transition(
  item: WorkItem,
  event: WorkItemEvent,
  policy: Policy,
): { item: WorkItem } | { rejected: string } {
  const { stage, kind } = item;
  if (!event.by.name.trim()) return { rejected: "Every change names who made it" };
  if (!moves[stage].length) return { rejected: `The item is ${stage}, which is final` };
  switch (event.type) {
    case "move": {
      const { to } = event;
      if (to === "done") return { rejected: "Only a merged PR takes an item to done" };
      if (!moves[stage].includes(to))
        return { rejected: `An item can't move from ${stage} to ${to}` };
      if (to === "building" && policy.specRequiredFor.includes(kind) && !item.specApprovedBy)
        return { rejected: `A ${kind} needs a spec a person approved before building` };
      return {
        item: {
          ...item,
          stage: to,
          specApprovedBy: to === "spec" || to === "triage" ? null : item.specApprovedBy,
          waitingOnYou: to !== "cancelled" && item.waitingOnYou,
        },
      };
    }
    case "approve-spec":
      if (event.by.kind !== "human") return { rejected: "Only a person approves a spec" };
      if (stage !== "spec")
        return { rejected: `A spec is approved in the spec stage, not in ${stage}` };
      return { item: { ...item, specApprovedBy: event.by.name } };
    case "merge":
      if (!mergeable.includes(stage)) return { rejected: `An item in ${stage} has no PR to merge` };
      if (!web.safeParse(event.pr).success)
        return { rejected: "An item is done only with the URL of its merged PR" };
      return { item: { ...item, stage: "done", pr: event.pr, waitingOnYou: false } };
    case "wait":
      return { item: { ...item, waitingOnYou: true } };
    case "resume":
      return { item: { ...item, waitingOnYou: false } };
  }
}
