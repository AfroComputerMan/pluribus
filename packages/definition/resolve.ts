export type Source = { type: string; file: string; name: string; data: any };

export type Repository = { owner: string; name: string; codeForge?: string };
export type McpServer =
  | { command: string; args?: string[]; env?: Record<string, string> }
  | { url: string; headers?: Record<string, string> };
export type Hook = {
  format: string;
  path: string;
  repository?: Repository;
  strict?: boolean;
  onAsk?: "deny" | "fail_run";
  allowDeferred?: boolean;
};
export type NetworkPolicy = { allowedHosts?: string[]; deniedHosts?: string[] };
export type Harness = {
  type?: "omp" | "claude" | "codex";
  model?: string;
  reasoningLevel?: string;
  auth?: { source: "subscription" | "local" } | { source: "apiKeySecret"; secretName: string };
};
export type Settings = {
  model?: string;
  harness?: Harness;
  runner?: string;
  secrets: string[];
  mcpServers: Record<string, McpServer>;
  hooks: Hook[];
  networkPolicy?: NetworkPolicy;
  requiredRepos: Repository[];
};
type Nullable<T> = { [K in keyof T]?: T[K] | null };
type Overrides = Omit<Nullable<Settings>, "harness"> & { harness?: Nullable<Harness> };

export type Trigger = {
  provider: string;
  event: string;
  filter?: Record<string, unknown>;
  schedule?: { cron: string; name?: string | null };
};
export type Worker = {
  workerRole: "foreman" | "triage" | "spec" | "implement" | "review" | "verify" | "custom";
  description?: string | null;
  spawnableBy?: string[];
  extends?: unknown;
  body: string;
  settings: Settings;
};
export type Automation = {
  displayName?: string | null;
  enabled: boolean;
  triggers?: Trigger[];
  extends?: unknown;
  body: string;
} & (
  | { stage: string; worker?: undefined; settings?: undefined }
  | { stage?: undefined; worker: string; settings?: Settings }
);
export type Skill = { name: string; description: string; body: string };
export type Policy = {
  specRequiredFor: string[];
  mergeInto: string;
  humanOnlyBranches: string[];
  hardStops: string[];
  assumptionCap: number;
  stages: (
    | "inbox"
    | "ready"
    | "triage"
    | "spec"
    | "building"
    | "ci-wait"
    | "review"
    | "done"
    | "cancelled"
  )[];
};
type AsWritten = Record<string, unknown>;
export type FactoryConfig = {
  factory: AsWritten & { name: string; description?: string | null; repositories: Repository[] };
  policy?: Policy;
  workers: Map<string, Worker>;
  automations: Map<string, Automation>;
  skills: Map<string, Skill>;
  scorers: Map<string, AsWritten & { body: string }>;
  runners: Map<string, AsWritten>;
  webhooks: Map<string, AsWritten>;
};

function override(base: Settings, own: Overrides): Settings {
  return {
    model: own.model ?? (own.harness ? undefined : base.model),
    harness: own.harness
      ? overrideHarness(base.harness ?? {}, own.harness)
      : own.model
        ? undefined
        : base.harness,
    runner: own.runner ?? base.runner,
    secrets: own.secrets ?? base.secrets,
    mcpServers: own.mcpServers ?? base.mcpServers,
    hooks: own.hooks ?? base.hooks,
    networkPolicy: own.networkPolicy ?? base.networkPolicy,
    requiredRepos: [...base.requiredRepos, ...(own.requiredRepos ?? [])],
  };
}

function overrideHarness(base: Harness, own: Nullable<Harness>): Harness {
  const { reasoningLevel = base.reasoningLevel, auth = base.auth } = own;
  return {
    type: own.type ?? base.type,
    model: own.model ?? base.model,
    reasoningLevel: reasoningLevel || undefined,
    auth: auth ?? undefined,
  };
}

export function resolveConfig(sources: Source[]): FactoryConfig {
  const files = (type: string) =>
    sources.filter((source) => source.type === type).map(({ name, data }) => [name, data] as const);

  const [[, factory]] = files("factory");
  const defaults = override(
    {
      secrets: [],
      mcpServers: {},
      hooks: [],
      networkPolicy: factory.networkPolicy ?? undefined,
      requiredRepos: [],
    },
    factory.workerDefaults ?? factory.agentDefaults ?? {},
  );
  const workers = new Map(
    files("worker").map(([name, worker]): [string, Worker] => {
      const settings = override(defaults, worker);
      settings.hooks = [...settings.hooks, ...(factory.hooks ?? [])];
      return [name, { ...worker, workerRole: worker.workerRole ?? "custom", settings }];
    }),
  );
  const [foreman] = [...workers].find(([, worker]) => worker.workerRole === "foreman")!;
  const automations = new Map(
    files("automation").map(([name, file]): [string, Automation] => {
      const automation = { ...file, enabled: file.enabled ?? true };
      if (file.stage) return [name, automation];
      const worker = file.worker ?? foreman;
      const base = workers.get(worker)?.settings;
      return [name, { ...automation, worker, settings: base && override(base, file) }];
    }),
  );
  return {
    factory,
    policy: files("policy")[0]?.[1],
    workers,
    automations,
    skills: new Map(files("skill")),
    scorers: new Map(files("scorer")),
    runners: new Map(files("runner")),
    webhooks: new Map(files("webhook")),
  };
}
