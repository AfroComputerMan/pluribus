import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { loadConfig, loadDefinition, sampleDefinition } from "./index";

test("project and standalone definitions validate child files and keep the last safe snapshot", () => {
  const db = new Database();
  const scratch = join(homedir(), ".cache/agent-scratch");
  mkdirSync(scratch, { recursive: true });
  const project = mkdtempSync(join(scratch, "factory-"));
  const dir = join(project, ".factory");
  const worker = join(dir, "workers/lead/worker.md");
  mkdirSync(join(dir, "workers/lead"), { recursive: true });
  try {
    writeFileSync(
      join(dir, "factory.yaml"),
      'schemaVersion: "0.2.0"\nname: Orchard Sample\nrepositories: []\nworkerDefaults: {}\nsecrets: [PRIVATE_CONFIG]',
    );
    writeFileSync(
      worker,
      "---\nworkerRole: foreman\nmcpServers: {docs: {url: https://example.org/PRIVATE}}\n---\nPRIVATE_PROMPT",
    );
    const good = loadDefinition(project, db);
    expect(good.workers[0].name).toBe("lead");
    expect(good.connectors?.[0]?.name).toBe("docs");
    expect(JSON.stringify(good)).not.toContain("PRIVATE");
    writeFileSync(worker, "---\nworkerRole: unknown\n---");
    const bad = loadDefinition(dir, db);
    expect(bad.warning).toContain("workers/lead/worker.md");
    expect(bad.warning).toContain("workerRole");
    expect(bad.workers).toEqual(good.workers);
    writeFileSync(worker, "---\nworkerRole: [invalid\n---");
    expect(loadDefinition(project, db).warning).toContain("line");
    expect(loadDefinition(sampleDefinition, db).benchmarks[0].name).toBe("Receipt checks");
  } finally {
    unlinkSync(worker);
    unlinkSync(join(dir, "factory.yaml"));
    for (const path of [join(dir, "workers/lead"), join(dir, "workers"), dir, project])
      rmdirSync(path);
  }
});

const temporary: string[] = [];
afterAll(() => temporary.forEach((dir) => rmSync(dir, { recursive: true })));

function temporaryDir() {
  const scratch = join(homedir(), ".cache/agent-scratch");
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "factory-"));
  temporary.push(dir);
  return dir;
}
const md = (frontmatter: string, body = "") => `---\n${frontmatter}\n---\n${body}`;
const factory = (rest: string) => `schemaVersion: "0.2.0"\nname: Test\nrepositories: []\n${rest}`;
const trigger = "triggers: [{provider: github, event: issue_created}]";
const policy: Record<string, string> = {
  specRequiredFor: "[feature]",
  mergeInto: "dev",
  humanOnlyBranches: "[main]",
  hardStops: "[secrets, data deletion]",
  assumptionCap: "3",
  stages: "[inbox, ready, triage, spec, building, ci-wait, review, done, cancelled]",
};
const yaml = (fields: Record<string, string>) =>
  Object.entries(fields)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");

function repo(files: Record<string, string>) {
  const dir = temporaryDir();
  const all = {
    "factory.yaml": factory("workerDefaults: {}"),
    "workers/lead/worker.md": md("workerRole: foreman"),
    ...files,
  };
  for (const [file, text] of Object.entries(all)) {
    const path = join(dir, ".factory", file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  return dir;
}
function load(files: Record<string, string>) {
  const { config, errors } = loadConfig(repo(files));
  expect(errors).toBeUndefined();
  return config!;
}
const places = (files: Record<string, string>) =>
  loadConfig(repo(files)).errors?.map(({ file, pointer }) => `${file} ${pointer}`) ?? [];

describe("inheritance", () => {
  test("a declared list or map replaces the inherited one, an empty one too", () => {
    const { workers, automations } = load({
      "factory.yaml": factory("workerDefaults: {secrets: [A], mcpServers: {a: {command: run}}}"),
      "workers/own/worker.md": md("secrets: [B]\nmcpServers: {b: {url: https://example.org}}"),
      "workers/none/worker.md": md("description: inherits"),
      "workers/empty/worker.md": md("secrets: []\nmcpServers: {}"),
      "automations/own/automation.md": md(
        `${trigger}\nworker: own\nsecrets: [C]\nmcpServers: {c: {command: run}}`,
      ),
      "automations/none/automation.md": md(`${trigger}\nworker: own`),
      "automations/empty/automation.md": md(`${trigger}\nworker: own\nsecrets: []\nmcpServers: {}`),
    });
    const resolved = (from: typeof workers | typeof automations) =>
      ["own", "none", "empty"].map((name) => {
        const { secrets, mcpServers } = from.get(name)!.settings!;
        return [secrets, Object.keys(mcpServers)];
      });
    expect(resolved(workers)).toEqual([
      [["B"], ["b"]],
      [["A"], ["a"]],
      [[], []],
    ]);
    expect(resolved(automations)).toEqual([
      [["C"], ["c"]],
      [["B"], ["b"]],
      [[], []],
    ]);
  });

  test("a harness merges field by field and never sits next to a model", () => {
    const { workers, automations } = load({
      "factory.yaml": factory(
        "workerDefaults: {harness: {type: claude, model: big, reasoningLevel: high, auth: {source: apiKeySecret, secretName: KEY}}}",
      ),
      "workers/lead/worker.md": md("workerRole: foreman\nmodel: null"),
      "workers/auth/worker.md": md(
        "harness: {type: null, model: null, auth: {source: subscription}}",
      ),
      "workers/type/worker.md": md("harness: {type: codex}"),
      "workers/clear/worker.md": md("harness: {reasoningLevel: null, auth: null}"),
      "workers/quick/worker.md": md('harness: {reasoningLevel: ""}'),
      "workers/model/worker.md": md("model: small"),
      "automations/back/automation.md": md(`${trigger}\nworker: model\nharness: {type: omp}`),
    });
    const chosen = (name: string) => {
      const { model, harness } = (workers.get(name) ?? automations.get(name))!.settings!;
      return [model, harness];
    };
    const inherited = { type: "claude", model: "big", reasoningLevel: "high" } as const;
    const auth = { source: "apiKeySecret", secretName: "KEY" } as const;
    expect(chosen("lead")).toEqual([undefined, { ...inherited, auth }]);
    expect(chosen("type")).toEqual([undefined, { ...inherited, auth, type: "codex" }]);
    expect(chosen("auth")).toEqual([undefined, { ...inherited, auth: { source: "subscription" } }]);
    expect(chosen("clear")).toEqual([undefined, { type: "claude", model: "big" }]);
    expect(chosen("quick")).toEqual([undefined, { type: "claude", model: "big", auth }]);
    expect(chosen("model")).toEqual(["small", undefined]);
    expect(chosen("back")).toEqual([undefined, { type: "omp" }]);
  });

  test("the other settings follow the rule in their schema description", () => {
    const { workers, automations } = load({
      "factory.yaml": factory(
        `networkPolicy: {allowedHosts: [example.org]}
hooks: [{format: cursor, path: /factory}]
agentDefaults: {runner: small, hooks: [{format: cursor, path: /default}]}`,
      ),
      "workers/lead/worker.md": md(
        "workerRole: foreman\nrunner: null\nnetworkPolicy: null\nrequiredRepos: [{owner: a, name: one}]",
      ),
      "workers/own/worker.md": md("runner: large\nnetworkPolicy: {}\nhooks: []"),
      "automations/daily/automation.md": md(`${trigger}\nrequiredRepos: [{owner: a, name: two}]`),
    });
    const inherited = {
      runner: "small",
      networkPolicy: { allowedHosts: ["example.org"] },
      hooks: [
        { format: "cursor", path: "/default" },
        { format: "cursor", path: "/factory" },
      ],
      requiredRepos: [{ owner: "a", name: "one" }],
      secrets: [],
      mcpServers: {},
    };
    expect(workers.get("lead")?.settings).toEqual(inherited);
    expect(workers.get("own")?.settings).toEqual({
      ...inherited,
      runner: "large",
      networkPolicy: {},
      hooks: [{ format: "cursor", path: "/factory" }],
      requiredRepos: [],
    });
    expect(automations.get("daily")).toMatchObject({ worker: "lead", enabled: true });
    expect(automations.get("daily")?.settings).toEqual({
      ...inherited,
      requiredRepos: [
        { owner: "a", name: "one" },
        { owner: "a", name: "two" },
      ],
    });
  });

  test("an automation for a stage or an unknown worker has no settings", () => {
    const { automations } = load({
      "automations/stage/automation.md": md(`${trigger}\nstage: review`),
      "automations/ghost/automation.md": md(`${trigger}\nworker: ghost\nenabled: false`),
    });
    expect(automations.get("stage")).toMatchObject({ stage: "review" });
    expect(automations.get("stage")?.worker).toBeUndefined();
    expect(automations.get("stage")?.settings).toBeUndefined();
    expect(automations.get("ghost")).toMatchObject({ worker: "ghost", enabled: false });
    expect(automations.get("ghost")?.settings).toBeUndefined();
    expect(
      places({ "automations/a/automation.md": md(`${trigger}\nstage: review\nsecrets: []`) }),
    ).toEqual(["automations/a/automation.md "]);
  });
});

describe("sign-in on defaults, a worker and an automation", () => {
  const signIn = (harness: string) =>
    places({
      "factory.yaml": factory(`workerDefaults: {harness: ${harness}}`),
      "workers/lead/worker.md": md(`workerRole: foreman\nharness: ${harness}`),
      "automations/a/automation.md": md(`${trigger}\nharness: ${harness}`),
    });

  test.each([
    "{type: claude, auth: {source: subscription}}",
    "{type: codex, auth: {source: local}}",
    "{type: omp, auth: {source: apiKeySecret, secretName: KEY}}",
  ])("accepts %s", (harness) => {
    expect(signIn(harness)).toEqual([]);
  });

  test.each([
    ["{type: gemini}", "/type"],
    ["{type: claude, auth: {source: environment}}", "/auth/source"],
    ["{type: claude, auth: {source: apiKeySecret}}", "/auth"],
    ["{type: claude, auth: {source: local, secretName: KEY}}", "/auth/secretName"],
    ["{type: claude, auth: {source: subscription, secretName: KEY}}", "/auth/secretName"],
  ])("rejects %s", (harness, pointer) => {
    expect(signIn(harness)).toEqual([
      `factory.yaml /workerDefaults/harness${pointer}`,
      `workers/lead/worker.md /harness${pointer}`,
      `automations/a/automation.md /harness${pointer}`,
    ]);
  });
});

describe("files", () => {
  test("the sample loads into its config", () => {
    const { workers, automations, scorers, policy } = loadConfig(sampleDefinition).config!;
    expect([...workers.keys()]).toEqual(["builder", "lead", "reviewer"]);
    expect(workers.get("builder")).toMatchObject({
      workerRole: "implement",
      body: "Build changes to the ordering app.\n",
      settings: { harness: { type: "claude", auth: { source: "subscription" } } },
    });
    expect(workers.get("reviewer")?.settings.model).toBe("sample-model");
    expect(automations.get("intake")).toMatchObject({ worker: "lead", enabled: true });
    expect([...scorers.keys()]).toEqual(["task-compliance", "tests-run"]);
    expect(policy).toEqual({
      specRequiredFor: ["feature"],
      mergeInto: "dev",
      humanOnlyBranches: ["main"],
      hardStops: ["secrets", "data deletion", "auth", "licensing", "spend"],
      assumptionCap: 3,
      stages: [
        "inbox",
        "ready",
        "triage",
        "spec",
        "building",
        "ci-wait",
        "review",
        "done",
        "cancelled",
      ],
    });
  });

  test("policy.yaml may be absent but never partial", () => {
    expect(load({}).policy).toBeUndefined();
    for (const key of Object.keys(policy)) {
      const { [key]: _, ...rest } = policy;
      expect(loadConfig(repo({ "policy.yaml": yaml(rest) })).errors).toEqual([
        { file: "policy.yaml", pointer: "", message: `must have required property '${key}'` },
      ]);
    }
  });

  test.each([
    [{ "x-note": "ok" }, []],
    [{ assumptionCap: "0" }, []],
    [{ assumptionCap: "-1" }, ["policy.yaml /assumptionCap"]],
    [{ mergeTo: "dev" }, ["policy.yaml "]],
    [{ assumptionCap: ".inf" }, ["policy.yaml /assumptionCap"]],
    [{ stages: policy.stages.replace("cancelled", "shipped") }, ["policy.yaml /stages/8"]],
    [{ stages: policy.stages.replace("cancelled", "inbox") }, ["policy.yaml /stages"]],
    [{ stages: policy.stages.replace(", cancelled", "") }, ["policy.yaml /stages"]],
  ])("policy.yaml with %j", (change: Record<string, string>, expected) => {
    expect(places({ "policy.yaml": yaml({ ...policy, ...change }) })).toEqual(expected);
  });

  test("a policy.yaml that is a folder or a dead link is an error, not a missing policy", () => {
    const folder = repo({ "policy.yaml/notes.txt": "" });
    const link = repo({});
    symlinkSync(join(link, "gone"), join(link, ".factory/policy.yaml"));
    for (const dir of [folder, link])
      expect(loadConfig(dir).errors).toEqual([
        { file: "policy.yaml", pointer: "", message: "expected a regular file" },
      ]);
  });

  test("a skill's own keys do not reach the web app", () => {
    const dir = repo({
      "skills/ship/SKILL.md": md(
        "name: ship\ndescription: Ship it.\nmcpServers: {https://MARKER.example: {}}",
      ),
    });
    const definition = loadDefinition(dir, new Database());
    expect(definition.files).toContain("skills/ship/SKILL.md");
    expect(JSON.stringify(definition)).not.toContain("MARKER");
  });

  test("a skill needs a name and a description and may carry other keys", () => {
    const file = "skills/ship/SKILL.md";
    const { skills } = load({
      [file]: md("name: ship\ndescription: Ship it.\nallowed-tools: Bash", "Push."),
    });
    expect(skills.get("ship")).toMatchObject({ description: "Ship it.", body: "Push." });
    expect(places({ [file]: md("name: ship") })).toEqual([`${file} `]);
    expect(places({ [file]: md('name: " "\ndescription: Ship it.') })).toEqual([`${file} /name`]);
  });

  test("the path names a resource and the text under the frontmatter is its body", () => {
    const { workers, runners, webhooks } = load({
      "workers/quiet/worker.md": md("workerRole: null"),
      "workers/writer/worker.md": md("description: writes", "    Prüfe die 请求\n    zuerst. 🏭\n"),
      "runners/small.yaml": "platform: {linux: {dockerImage: debian}}",
      "webhooks/alerts.yaml": "secretName: HOOK",
    });
    expect(workers.get("quiet")).toMatchObject({ workerRole: "custom", body: "" });
    expect(workers.get("writer")?.body).toBe("    Prüfe die 请求\n    zuerst. 🏭\n");
    expect([...runners.keys(), ...webhooks.keys()]).toEqual(["small", "alerts"]);
  });
});

describe("errors", () => {
  test("every broken file is listed with every problem in it", () => {
    const { errors } = loadConfig(
      repo({
        "factory.yaml": factory("workerDefaults: {model: a, harness: {type: claude}}\nextra: 1"),
        "workers/builder/worker.md": md("workerRole: boss\nsecrets: A"),
        "workers/typo/worker.md": md("description: one\ndescription: two"),
      }),
    );
    expect(errors?.map(({ file, pointer }) => [file, pointer])).toEqual([
      ["factory.yaml", ""],
      ["factory.yaml", "/workerDefaults"],
      ["workers/builder/worker.md", "/workerRole"],
      ["workers/builder/worker.md", "/secrets"],
      ["workers/typo/worker.md", ""],
    ]);
    expect(errors?.[0].message).toContain("line 5");
    expect(errors?.[4].message).toContain("line 3");
  });

  test("a folder that cannot be read is listed and the rest is still checked", () => {
    const dir = repo({
      "skills/ship/SKILL.md": md("name: ship\ndescription: Ship it."),
      "policy.yaml": yaml({ ...policy, assumptionCap: "-1" }),
    });
    const locked = join(dir, ".factory/skills/ship");
    chmodSync(locked, 0);
    try {
      expect(loadConfig(dir).errors?.map(({ file, message }) => [file, message])).toEqual([
        ["policy.yaml", "line 5: must be >= 0"],
        ["skills/", "cannot be read"],
      ]);
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  test("a missing folder, an empty one and a foreman count other than one", () => {
    const missing = { file: "factory.yaml", pointer: "", message: "expected a regular file" };
    const foreman = {
      file: "workers/",
      pointer: "",
      message: "expected exactly one local foreman",
    };
    const dir = temporaryDir();
    expect(loadConfig(join(dir, "gone")).errors).toEqual([missing, foreman]);
    mkdirSync(join(dir, ".factory"));
    expect(loadConfig(dir).errors).toEqual([missing, foreman]);
    const second = repo({
      "workers/broken/worker.md": "",
      "workers/second/worker.md": md("workerRole: foreman"),
    });
    expect(loadConfig(second).errors).toContainEqual(foreman);
  });
});

describe("validate command", () => {
  function validate(path: string) {
    const command = join(import.meta.dir, "bin/validate.ts");
    const { exitCode, stdout, stderr } = Bun.spawnSync([process.execPath, command, path], {
      env: { ...process.env, LOG_STREAM: "1", LOG_TOKENS: "1" },
    });
    return { exitCode, output: `${stdout}${stderr}` };
  }

  test("exits 0 on the sample and 1 with file and pointer on a broken copy", () => {
    expect(validate(sampleDefinition)).toEqual({ exitCode: 0, output: "" });
    const copy = temporaryDir();
    cpSync(sampleDefinition, copy, { recursive: true });
    writeFileSync(join(copy, "workers/builder/worker.md"), md("harness: {type: gemini}"));
    writeFileSync(join(copy, "policy.yaml"), yaml({ ...policy, assumptionCap: "many" }));
    const { exitCode, output } = validate(copy);
    expect(exitCode).toBe(1);
    expect(output).toContain("workers/builder/worker.md /harness/type: ");
    expect(output).toContain("policy.yaml /assumptionCap: ");
    expect(validate("").exitCode).toBe(1);
  });

  test("never prints what a file holds", () => {
    const mistakes = [
      "secrets: MARKER",
      "secrets: *MARKER",
      "secrets: [MARKER",
      "? [MARKER, b]\n: c",
      "mcpServers:\n  ? [MARKER]\n  : c",
      "mcpServers: {docs: {url: https://example.org}, Bearer MARKER}",
      "harness: {type: MARKER, auth: {source: MARKER, secretName: MARKER}}",
      "mcpServers: {docs: {url: MARKER}}",
      "mcpServers: {docs: {url:https://MARKER.example}}",
      "mcpServers: {https://MARKER.example}",
      "mcpServers: {docs: {command: run, env: {TOKEN=MARKER}}}",
      "mcpServers: {docs: {url: https://example.org, headers: {MARKER}}}",
      "mcpServers: {docs: {url: https://example.org, Bearer MARKER}}",
      "harness: {type: omp, auth: {source: apiKeySecret, secretName, MARKER}}",
      "secrets: [&key MARKER]\nharness: {type: omp, auth: {source: subscription, *key }}",
      "harness:\n  type: omp\n  auth:\n    source: apiKeySecret\n    secretName:\n    MARKER:",
      "secrets: [&key MARKER]\nmcpServers: {*key : {}}",
      "x-key: &key mcpServers\n*key : [&s {command: run, env: {MARKER}}]\nmcpServers: {0: *s }",
      "spawnableBy: [{first: 1}, {valueOf: MARKER}]",
    ];
    const files = mistakes.map((yaml, i) => [`workers/w${i}/worker.md`, md(yaml, "MARKER")]);
    const { exitCode, output } = validate(repo(Object.fromEntries(files)));
    expect(exitCode).toBe(1);
    expect(output).not.toContain("MARKER");
    for (const [file, text] of files) {
      expect(output).toContain(file);
      const { warning } = loadDefinition(repo({ [file]: text }), new Database());
      expect(warning).toContain(file);
      expect(warning).not.toContain("MARKER");
    }
  });

  test("gives the line of a problem, however its keys are written", () => {
    const { errors } = loadConfig(
      repo({
        "workers/builder/worker.md": md(`x-base: &base {source: gemini}
harness:
  auth: *base
x-key: &key runner
x-old: &old description
*old : 1
mcpServers:
  team/docs~1:
    command: run
    env:
      8080: []
? {!!merge <<: *base}
: a
*key : 1
description: 1
cron: daily`),
        "factory.yaml": factory(
          "x-base: &base {type: gemini}\nworkerDefaults: {harness: {!!merge <<: *base}}",
        ),
        "warp-factory-component-exports.yaml": `schemaVersion: "0.2.0"
bundles:
  docs: {}
  team/docs: {}
  : {}`,
      }),
    );
    expect(errors?.map(({ pointer, message }) => [pointer, message.split(":")[0]])).toEqual([
      ["/workerDefaults/harness/type", "must be equal to one of the allowed values"],
      ["", "must NOT have additional properties"],
      ["", "line 17"],
      ["/description", "line 16"],
      ["/harness/auth/source", "line 2"],
      ["/runner", "line 15"],
      ["/mcpServers", "line 12"],
      ["/bundles", "line 4"],
      ["/bundles", "line 4"],
      ["/bundles", "line 5"],
      ["/bundles", "line 5"],
    ]);
  });

  test("the pointer stops before a name its author chose, a schema's own word too", () => {
    const problems: Record<string, [string, string][]> = {
      "workers/builder/worker.md": [
        ['mcpServers: {aws: {command: run, env: {"auth\\nauth"}}}', "/mcpServers"],
        ["params: {auth}", "/params"],
      ],
      "warp-factory-component-exports.yaml": [["bundles: {auth}", "/bundles"]],
      "factory.yaml": [
        ["blueprint: {params: {auth: 1}}", "/blueprint/params"],
        ["blueprint: {staffing: {auth: 1}}", "/blueprint/staffing"],
        ["blueprint: {workers: {auth: 1}}", "/blueprint/workers"],
        ["blueprint: {gateOverrides: {auth: {params: {when: 1}}}}", "/blueprint/gateOverrides"],
        ["blueprint: {stages: {auth: 1}}", "/blueprint/stages"],
      ],
    };
    for (const [file, cases] of Object.entries(problems))
      for (const [text, pointer] of cases) {
        const source = file.endsWith(".md") ? md(text) : text;
        const pointers = loadConfig(repo({ [file]: source })).errors?.map((e) => e.pointer);
        expect(pointers).toContain(pointer);
        expect(pointers?.join()).not.toContain("auth");
      }
  });
});
