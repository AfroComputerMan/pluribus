import type { WorkItem } from "../../packages/protocol";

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

export function transition(
  item: WorkItem,
  event: WorkItemEvent,
  _policy: Policy,
): { item: WorkItem } | { rejected: string } {
  return { item: event.type === "move" ? { ...item, stage: event.to } : item };
}
