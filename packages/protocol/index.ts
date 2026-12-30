import { z } from "zod";
const str = z.string();
const web = str.url().regex(/^https:\/\//);
const num = z.number().finite().optional();
const entry = z.object({ name: str, description: str, detail: str, result: str.optional() });
export const definition = z.object({
  connectors: z.array(entry).optional(),
  name: str,
  description: str,
  version: str,
  repositories: z.array(str),
  workers: z.array(entry),
  automations: z.array(entry),
  scorers: z.array(entry),
  benchmarks: z.array(entry),
  files: z.array(str),
  warning: str.optional(),
});
export const verdict = z.object({
  scorer: z.enum(["tests-run", "task-compliance"]),
  result: z.enum(["pass", "fail", "unknown"]),
  quote: str.min(1).max(600),
  reason: str.min(1).max(500),
});
export const run = z.object({
  id: str,
  title: str,
  stage: str,
  waiting: str.optional(),
  parked: z.boolean().optional(),
  waitingSince: str.optional(),
  updated: str.optional(),
  model: str.optional(),
  historyOnly: z.boolean().optional(),
  workers: z.array(str).optional(),
  scores: z.array(verdict).optional(),
  thread: web.or(str.regex(/^t3-thread:\/\//).optional()),
  issue: web.optional(),
  pr: web.optional(),
  events: z.array(
    z.object({
      stage: str,
      text: str,
      at: str.optional(),
      worker: str.optional(),
      role: str.optional(),
      duration: num,
      gate: z.boolean().optional(),
    }),
  ),
  lane: str.optional(),
  merged: str.optional(),
  cost: num,
  turns: num,
  hours: num,
  rounds: num,
  handovers: num,
});
const meta = z.object({
  updated: str.optional(),
  coverageStart: str.optional(),
  costLabel: str.optional(),
  mergedStage: str.optional(),
  proposals: z.array(z.object({ title: str, text: str, at: str })).optional(),
  definition: definition.optional(),
  name: str,
  newIssue: web.optional(),
  stages: z.array(str),
  edges: z.array(z.tuple([str, str])),
  warning: str.optional(),
});
export const factory = meta.extend({ runs: z.array(run) });
export type Factory = z.infer<typeof factory>;
export type Run = z.infer<typeof run>;
const cursor = z.object({ log: str, seq: z.number().int().nonnegative() });
export const request = z.object({
  v: z.literal(1),
  ping: z.number().optional(),
  device: str.max(100).optional(),
  revoke: z.number().int().positive().optional(),
  grade: str.max(200).optional(),
  page: str.regex(
    /^(home|runs|metrics|blueprint|workers|automations|scorers|self-improvement|benchmarks|definition|settings|connectors|run\/.{1,200})$/,
  ),
  key: str.max(128),
  since: cursor.optional(),
});
export const frame = cursor.extend({
  v: z.literal(1),
  page: str,
  token: str.optional(),
  devices: z
    .array(z.object({ id: z.number(), name: str, expires: z.number(), current: z.boolean() }))
    .optional(),
  pong: z.number().optional(),
  grading: str.optional(),
  reset: z.boolean(),
  meta,
  runs: z.array(run),
  removed: z.array(str),
});
export type Frame = z.infer<typeof frame>;
export function apply(old: Frame | undefined, next: Frame): Frame {
  if (!old || next.reset) return next;
  const rows = new Map(old.runs.map((r) => [r.id, r]));
  for (const id of next.removed) rows.delete(id);
  for (const r of next.runs) rows.set(r.id, r);
  return { ...next, runs: [...rows.values()] };
}
