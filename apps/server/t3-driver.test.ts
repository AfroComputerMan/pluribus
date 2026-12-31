import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunEvent, RunRequest } from "./driver";
import { t3Driver } from "./t3-driver";

const root = mkdtempSync(join(tmpdir(), "t3-driver-"));
afterAll(() => rmSync(root, { recursive: true }));
function git(cwd: string, ...args: string[]) {
  const who = ["-c", "user.name=Sam", "-c", "user.email=sam@example.org"];
  const cmd = ["git", "-C", cwd, ...who, "-c", "commit.gpgsign=false", ...args];
  const { exitCode, stdout, stderr } = Bun.spawnSync(cmd);
  if (exitCode) throw Error(stderr.toString());
  return stdout.toString().trim();
}
const remote = join(root, "remote/");
const origin = join(remote, "orchard/shop.git");
git(root, "init", "-q", "--bare", "-b", "dev", origin);
git(root, "clone", "-q", origin, "seed");
git(join(root, "seed"), "commit", "-q", "--allow-empty", "-m", "start");
git(join(root, "seed"), "push", "-q", "origin", "HEAD:dev");

const logged = spyOn(console, "log").mockImplementation(() => {});
afterAll(() => logged.mockRestore());
beforeEach(() => void logged.mockClear());
const logs = () => logged.mock.calls.map(([line]) => JSON.parse(line));

type Thread = {
  threadId: string;
  title: string;
  createdAt: string;
  status: string;
  activeRunId: string | null | undefined;
  pendingBackgroundTasks?: unknown[];
  branch: string | null;
  worktreePath: string | null;
  messages: { role: string; runId: string; text: string }[];
};
type Answer = { code: number; out: string; err: string };
const says = (value: unknown): Answer => ({ code: 0, out: JSON.stringify(value), err: "" });
const fails = (err: string): Answer => ({ code: 1, out: "", err });

function setup() {
  const dir = mkdtempSync(join(root, "case-"));
  const worktrees = join(dir, "worktrees");
  const threads: Thread[] = [];
  const projects = new Set<string>();
  const calls: { args: string[]; input?: string }[] = [];
  const pauses: number[] = [];

  function answer(args: string[], input = ""): Answer {
    const verb = args.slice(0, 2).join(" ");
    const flag = (name: string) => args[args.indexOf(name) + 1]!;
    if (verb === "project add") {
      const path = args.at(-1)!;
      if (projects.has(path)) return fails(`An active project already exists for '${path}'.`);
      projects.add(path);
      return says("");
    }
    if (verb === "thread start") {
      const threadId = "mcp:" + (threads.length + 1);
      const [branch, project] = [flag("--branch"), args.at(-2)!];
      if (git(project, "branch", "--list", branch))
        return fails(`Branch "${branch}" already exists in project "shop". No thread was created.`);
      const worktreePath = join(worktrees, threadId.replace(":", "-"));
      git(project, "worktree", "add", "-q", "-b", branch, worktreePath, flag("--worktree"));
      threads.push({
        threadId,
        title: flag("--title"),
        createdAt: new Date().toISOString(),
        status: "running",
        activeRunId: "run:1",
        branch,
        worktreePath,
        messages: [{ role: "user", runId: "run:1", text: input }],
      });
      return says({ threadId });
    }
    if (verb === "thread list") return says(threads);
    const id = args.find((arg) => arg.startsWith("mcp:"));
    const thread = threads.find(({ threadId }) => threadId === id);
    if (!thread) return fails(`Thread ${id} is no longer available. Thread ids belong to one env`);
    if (verb === "thread send") thread.messages.push({ role: "user", runId: "run:2", text: input });
    const { messages, ...state } = thread;
    return says({ thread: state, messages: flag("--messages") === "0" ? [] : messages });
  }

  const t3 = {
    dir,
    worktrees,
    threads,
    calls,
    pauses,
    onCall: (_args: string[]): Answer | void => {},
    onPause: () => {},
    launches: () => calls.filter(({ args }) => args.join(" ").startsWith("thread start")).length,
    open(options: Parameters<typeof t3Driver>[2] = {}) {
      const db = new Database(join(dir, "factory.sqlite"));
      db.run("PRAGMA synchronous=OFF");
      const driver = t3Driver(db, dir, {
        providers: "",
        worktrees,
        remote,
        fsType: async () => 0,
        run: async ([, ...args], _signal, input) => {
          calls.push({ args, input });
          return t3.onCall(args) ?? answer(args, input);
        },
        pause: async (ms) => {
          pauses.push(ms);
          t3.onPause();
        },
        ...options,
      });
      return { ...driver, db };
    },
    answer,
  };
  return t3;
}
const request: RunRequest = {
  workItem: { id: 7, title: "Fix totals" },
  agent: {
    name: "engineer",
    harness: { type: "claude", model: "small", auth: { source: "subscription" } },
  },
  repo: "orchard/shop",
  base: "dev",
  prompt: "Fix the totals of the shop",
};

test("a run is found again after a restart instead of being started twice", async () => {
  const t3 = setup();
  const before = t3.open();
  const run = await before.start(request);
  before.db.close();

  const after = t3.open();
  expect(await after.start(request)).toEqual(run);
  expect(t3.launches()).toBe(1);
  expect(await after.status(run)).toBe("running");
  expect(run).toMatchObject({
    item: 7,
    driver: "t3",
    agent: "engineer",
    branch: "plu/7-fix-totals",
    thread: "mcp:1",
    worktree: join(t3.worktrees, "mcp-1"),
    ended: null,
  });
});
