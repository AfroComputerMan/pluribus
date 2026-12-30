import { expect, test } from "bun:test";
import { factoryWrite } from "./factory-write";

test("the explicit factory action uses the verified repository, latest handover and bot format", async () => {
  const rules = 'export T3_ANSWER_RULE=End every "Sam answered in T3:" comment';
  const target = { repo: "sample/orchard", id: 14 };
  const action = {
    kind: "answer" as const,
    issue: 2,
    questionId: "first",
    question: "Choose a colour?\nRed or blue?",
    answer: "Blue.",
  };
  const note = {
    id: "first",
    body: action.question + "\n<!-- factory:handover -->",
    createdAt: "2026-01-01T00:00:00Z",
  };
  const issue = {
    id: "issue-node",
    number: 2,
    state: "OPEN",
    labels: { nodes: [{ name: "needs-info" }] },
    comments: { nodes: [note] },
    closedByPullRequestsReferences: { nodes: [] },
  };
  const repo = {
    id: "repo-node",
    databaseId: 14,
    nameWithOwner: target.repo,
    issue,
    label: { id: "ready" },
  };
  const sent: object[] = [];
  const url = "https://github.com/sample/orchard/issues/2";
  const gh = async (query: string, variables: object) => {
    if (query.startsWith("query")) return { repository: repo };
    sent.push(variables);
    return {
      addComment: { commentEdge: { node: { url: url + "#issuecomment-3" } } },
      createIssue: { issue: { url } },
    };
  };
  const allowed = () => true;
  const initial = process.env.FACTORY_WRITES;
  try {
    delete process.env.FACTORY_WRITES;
    await expect(factoryWrite(target, action, allowed, gh, rules)).rejects.toThrow("disabled");
    process.env.FACTORY_WRITES = "1";
    await expect(factoryWrite({ ...target, id: 15 }, action, allowed, gh, rules)).rejects.toThrow(
      "repository",
    );
    await expect(
      factoryWrite(target, { ...action, question: "Other?" }, allowed, gh, rules),
    ).rejects.toThrow("changed");
    await expect(
      factoryWrite(target, { ...action, questionId: "same words, asked again" }, allowed, gh, rules),
    ).rejects.toThrow("changed");
    await expect(factoryWrite(target, action, () => false, gh, rules)).rejects.toThrow("Access");
    expect(sent).toEqual([]);
    expect(await factoryWrite(target, action, allowed, gh, rules)).toBe(url + "#issuecomment-3");
    expect(sent).toEqual([
      {
        input: {
          subjectId: "issue-node",
          body: "Sam answered in T3:\n\n> Choose a colour?\n> Red or blue?\n\nBlue.\n\n<!-- factory:answer-for 2 -->",
        },
      },
    ]);
    issue.comments.nodes.push({
      id: "reply",
      createdAt: "2026-01-02T00:00:00Z",
      body: "Other answer.",
    });
    await expect(factoryWrite(target, action, allowed, gh, rules)).rejects.toThrow("answered");
    for (const ready of [true, false])
      await factoryWrite(
        target,
        { kind: "issue", ready, title: "New item", description: "Details" },
        allowed,
        gh,
      );
    expect(sent.slice(1)).toEqual(
      [true, false].map((ready) => ({
        input: {
          repositoryId: "repo-node",
          title: "New item",
          body: "Details",
          ...(ready ? { labelIds: ["ready"] } : {}),
        },
      })),
    );
  } finally {
    if (initial === undefined) delete process.env.FACTORY_WRITES;
    else process.env.FACTORY_WRITES = initial;
  }
});

test("factory checkout is never a custom connector directory", async () => {
  const before = process.env.FACTORY_PATH;
  try {
    process.env.FACTORY_PATH = import.meta.dir;
    const { connectors } = await import("./connectors");
    const factory = { name: "Sample", runs: [], stages: [], edges: [] };
    await expect(connectors(import.meta.dir + "/../web", factory)).rejects.toThrow("outside");
  } finally {
    if (before === undefined) delete process.env.FACTORY_PATH;
    else process.env.FACTORY_PATH = before;
  }
});
test("the factory CLI sees only its own login and expired authentication keeps a safe error", async () => {
  const { mkdirSync, mkdtempDisposableSync, writeFileSync, existsSync } = await import("node:fs");
  const scratch = process.env.HOME + "/.cache/agent-scratch";
  mkdirSync(scratch, { recursive: true });
  using fake = mkdtempDisposableSync(scratch + "/fake-factory-");
  const config = fake.path + "/factory-github-app/gh";
  mkdirSync(config, { recursive: true });
  writeFileSync(config + "/hosts.yml", "");
  writeFileSync(
    fake.path + "/gh",
    `#!/bin/sh
[ "$GH_CONFIG_DIR" = "$PATH/factory-github-app/gh" ] || exit 1
[ -z "$GH_TOKEN$GITHUB_TOKEN" ] || exit 1
[ "$*" = "api graphql --hostname github.com --input -" ] || exit 1
echo called > "$PATH/called"
echo 'private diagnostic' >&2
exit 4
`,
    { mode: 0o700 },
  );
  const env = {
    FACTORY_WRITES: "1",
    PATH: fake.path,
    AGENTS_ENV_FILE: fake.path + "/env",
    GITHUB_TOKEN: "unused",
    GH_TOKEN: "unused",
  };
  const old = Object.keys(env).map((k) => [k, process.env[k]] as const);
  try {
    Object.assign(process.env, env);
    await expect(
      factoryWrite(
        { id: 2, repo: "sample/demo" },
        { kind: "issue", ready: false, title: "Draft", description: "Example" },
        () => true,
      ),
    ).rejects.toThrow(
      "Factory bot login unavailable or expired. Keep the draft and check GitHub before retrying.",
    );
    expect(existsSync(fake.path + "/called")).toBe(true);
  } finally {
    for (const [k, v] of old)
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
});
