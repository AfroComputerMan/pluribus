import type { WorkItem } from "../../packages/protocol";

export type Agent = {
  name: string;
  harness: {
    type?: "omp" | "claude" | "codex";
    model?: string;
    reasoningLevel?: string;
    auth?: { source: "subscription" | "apiKeySecret" | "local" };
  };
};
export type RunRequest = {
  workItem: Pick<WorkItem, "id" | "title">;
  agent: Agent;
  repo: string;
  base: string;
  prompt: string;
};
export type RunRef = {
  id: number;
  item: number;
  driver: string;
  agent: string;
  branch: string;
  thread: string;
  worktree: string | null;
  started: string;
  ended: string | null;
};
export type RunStatus = "running" | "settled" | "dead";
export type RunEvent =
  | { type: "message"; role: string; text: string }
  | { type: "status"; status: RunStatus };

export interface Driver {
  capabilities: { stop: boolean };
  start(request: RunRequest): Promise<RunRef>;
  send(run: RunRef, text: string): Promise<void>;
  stop(run: RunRef): Promise<void>;
  status(run: RunRef): Promise<RunStatus>;
  events(run: RunRef): AsyncIterableIterator<RunEvent>;
}
