import { z } from "zod";
export const repoName = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_][a-z0-9_.-]{0,99}$/i;
const str = z.string();
export const web = str.url().regex(/^https:\/\//);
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
export const taskTypes = ["Bug fix", "Design", "Feature", "Retro", "Factory", "Task"] as const;
export function taskType(title: string): (typeof taskTypes)[number] {
  if (/\b(retro|retrospective|postmortem)\b/i.test(title)) return "Retro";
  if (/\b(design|redesign|mockup|openpencil|figma|wireframe)\b/i.test(title)) return "Design";
  if (/^(factory|ci|automation)\b|\bfactory change\b/i.test(title)) return "Factory";
  if (
    /\b(bug|bugfix|fix|fixes|broken|crash|crashes|regression|fails?|incorrect|wrong|missing|twice)\b/i.test(
      title,
    )
  )
    return "Bug fix";
  if (
    /\b(feat|feature|add|introduce|support|enable|implement|new|allow|build|create)\b/i.test(title)
  )
    return "Feature";
  return "Task";
}
const taskKind = z.enum(taskTypes);
export const run = z.object({
  type: taskKind.optional(),
  images: z.array(str.regex(/^(?:data:image\/webp;base64,|$)/)).optional(),
  id: str,
  title: str,
  stage: str,
  waiting: str.optional(),
  parked: z.boolean().optional(),
  waitingSince: str.optional(),
  questionId: str.optional(),
  updated: str.optional(),
  model: str.optional(),
  historyOnly: z.boolean().optional(),
  workers: z.array(str).optional(),
  scores: z.array(verdict).optional(),
  thread: web.or(str.regex(/^t3-thread:\/\//).optional()),
  issue: web.optional(),
  pr: web.optional(),
  branch: str.optional(),
  ci: str.optional(),
  checks: web.optional(),
  note: str.optional(),
  noteAt: str.optional(),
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
export const columns = ["Backlog", "In progress", "Review", "Done"] as const;
const id = z.number().int().positive();
const label = str.trim().min(1).max(100);
const named = z.object({ id, title: str });
const project = z.object({ id, name: str, repo: str, github: z.boolean() });
const task = named.extend({
  creating: z.boolean().optional(),
  type: taskKind.optional(),
  run: str.optional(),
  project: id,
  status: z.enum(columns),
  description: str,
  issue: web.optional(),
  updates: z.array(z.object({ text: str, at: str })),
});
const workspace = z.object({
  projects: z.array(project),
  repos: z.array(str),
  connected: z.array(str),
  protected: z.array(str),
  tasks: z.array(task),
  install: web.optional(),
  registration: z.object({ manifest: str, state: str, repository: str.optional() }).optional(),
  error: str.optional(),
  loading: z.boolean().optional(),
  lastTask: id.optional(),
});
export type Workspace = z.infer<typeof workspace>;
export const workItemStages = [
  "inbox",
  "ready",
  "triage",
  "spec",
  "building",
  "ci-wait",
  "review",
  "done",
  "cancelled",
] as const;
export const workItemKinds = ["feature", "fix", "design", "retro", "factory", "task"] as const;
export const workItem = named.extend({
  kind: z.enum(workItemKinds),
  issue: web.nullable(),
  stage: z.enum(workItemStages),
  waitingOnYou: z.boolean(),
  specApprovedBy: str.nullable(),
  pr: web.nullable(),
  version: id,
  updated: str,
});
export type WorkItem = z.infer<typeof workItem>;
const work = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("move"),
    from: z.enum(columns),
    run: str.min(1).max(200),
    status: z.enum([...columns, "Auto"]),
  }),
  z.object({ kind: z.literal("type"), id, type: taskKind }),
  z.object({ kind: z.literal("link"), id, run: str.max(200) }),
  z.object({ kind: z.literal("project"), name: label, repo: str.max(240) }),
  z.object({ kind: z.literal("mode"), project: id, github: z.boolean() }),
  z.object({
    kind: z.literal("task"),
    type: taskKind.optional(),
    github: z.boolean(),
    project: id,
    title: str.trim().min(1).max(200),
    description: str.max(6000),
  }),
  z.object({
    kind: z.literal("update"),
    id,
    from: z.enum(columns).optional(),
    status: z.enum(columns).optional(),
    text: str.max(4000),
  }),
  z.object({ kind: z.literal("refresh") }),
  z.object({ kind: z.literal("register") }),
]);
export const factorySummary = z.object({
  id: str,
  name: str,
  repo: str.optional(),
  sample: z.boolean(),
  updated: str.optional(),
  warning: str.optional(),
  active: z.number(),
  waiting: z.number(),
  merged: z.number(),
  queued: z.number(),
});
export type FactorySummary = z.infer<typeof factorySummary>;
const actions = z.object({
  onboard: z.object({ repo: str.regex(repoName), name: label }).optional(),
  image: z.number().int().min(0).max(23).optional(),
  work: work.optional(),
  draft: z
    .object({
      id: str.max(200),
      questionId: str.max(250).optional(),
      text: str.max(6000),
      send: z.boolean().optional(),
    })
    .optional(),
  factoryTask: z
    .object({ title: str.trim().min(1).max(200), description: str.max(6000), ready: z.boolean() })
    .optional(),
  add: z.object({ name: label, url: str.max(1500) }).optional(),
  check: label.optional(),
  remove: label.optional(),
  heartbeat: z.literal(true).optional(),
  ping: z.number().optional(),
  revoke: id.optional(),
  grade: str.max(200).optional(),
});
export type Action = z.infer<typeof actions>;
export const request = actions.extend({
  v: z.literal(1),
  device: str.max(100).optional(),
  page: str.regex(
    /^(home|board(?:\/\d+)?|runs|metrics|blueprint|workers|automations|scorers|self-improvement(?:\/\d+)?|benchmarks|definition|settings|connectors|run\/.{1,200})$/,
  ),
  key: str.max(128),
  since: cursor.optional(),
});
export const frame = cursor.extend({
  v: z.literal(1),
  page: str,
  factories: z.array(factorySummary).optional(),
  icons: z.record(str, str).optional(),
  factoryWrites: z.boolean().optional(),
  sent: web.optional(),
  preview: str.regex(/^data:image\/webp;base64,/).optional(),
  token: str.optional(),
  workspace: workspace.optional(),
  workItems: z.array(workItem).optional(),
  cards: z.array(run.extend({ status: z.enum(columns) })).optional(),
  active: z.array(z.object({ id: str, title: str, stage: str })).optional(),
  questions: z.array(z.object({ id: str, title: str })).optional(),
  draft: str.optional(),
  tasks: z.array(named).optional(),
  evaluations: z.array(z.object({ title: str, at: str })).optional(),
  integrations: z
    .array(z.object({ name: str, state: str, custom: z.boolean().optional() }))
    .optional(),
  error: str.optional(),
  devices: z
    .array(
      z.object({
        id: z.number(),
        name: str,
        expires: z.number(),
        seen: z.number().nullable().optional(),
        current: z.boolean(),
      }),
    )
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
