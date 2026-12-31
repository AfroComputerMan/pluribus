import { afterAll, afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
afterEach(() => void setSystemTime());
const pastTheLease = () => setSystemTime(new Date(Date.now() + 91000));
const quick = { call: 10000, retry: 10, poll: 20, worktree: 10000 };
const hang = (signal: AbortSignal) =>
  new Promise<never>((_, reject) =>
    signal.addEventListener("abort", () => reject(Error("t3 was stopped before it answered"))),
  );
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
  messages: { role: string; text: string; runId: string | null }[];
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
        messages: [{ role: "user", text: input, runId: "run:1" }],
      });
      return says({ threadId });
    }
    if (verb === "thread list") return says(threads);
    const id = args.find((arg) => arg.startsWith("mcp:"));
    const thread = threads.find(({ threadId }) => threadId === id);
    if (!thread) return fails(`Thread ${id} is no longer available. Thread ids belong to one env`);
    if (verb === "thread send")
      thread.messages.push({ role: "user", text: input, runId: thread.activeRunId ?? null });
    const { messages, ...state } = thread;
    if (t3.hideWorktrees) state.worktreePath = null;
    return says({ thread: state, messages: flag("--messages") === "0" ? [] : messages });
  }

  let opened: Database | undefined;
  const t3 = {
    dir,
    worktrees,
    threads,
    calls,
    onCall: (_args: string[], _signal: AbortSignal): Answer | void | Promise<Answer> => {},
    hideWorktrees: false,
    launches: () => calls.filter(({ args }) => args.join(" ").startsWith("thread start")).length,
    open(options: Parameters<typeof t3Driver>[2] = {}, beside = false) {
      if (!beside) opened?.close();
      const lock = (opened = new Database(join(dir, "driver.lock")));
      const db = new Database(join(dir, "factory.sqlite"));
      db.run("PRAGMA synchronous=OFF");
      const driver = t3Driver(db, dir, {
        providers: "",
        worktrees,
        remote,
        fsType: async () => 0,
        ms: quick,
        lock,
        run: async ([, ...args], signal, input) => {
          signal.throwIfAborted();
          calls.push({ args, input });
          return (await t3.onCall(args, signal)) ?? answer(args, input);
        },
        ...options,
      });
      return { ...driver, db, lock };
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
  let rows: unknown[] = [];
  t3.onCall = () => {
    if (t3.calls.length === 1) rows = before.db.query("SELECT item FROM work_item_runs").all();
  };
  const run = await before.start(request);
  before.db.close();
  t3.onCall = () => {};

  expect(rows).toEqual([{ item: 7 }]);
  expect(t3.launches()).toBe(1);

  t3.calls.length = 0;
  const after = t3.open();
  expect(await after.start(request)).toEqual(run);
  expect(t3.calls).toEqual([]);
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

test("a crash at any step leaves one thread once the item is asked for again", async () => {
  for (const when of ["before", "after"]) {
    for (let step = 1; ; step++) {
      const t3 = setup();
      const first = t3.open();
      t3.onCall = (args) => {
        if (t3.calls.length < step) return;
        if (when === "after" && t3.calls.length === step) t3.answer(args, t3.calls.at(-1)!.input);
        throw Error("The server stopped");
      };
      const crashed = await first.start(request).then(
        () => false,
        () => true,
      );
      const done = t3.calls.length < step;
      first.db.close();
      t3.onCall = () => {};
      pastTheLease();
      const second = t3.open();
      const run = await second.start(request);
      expect(t3.threads.map(({ threadId }) => threadId)).toEqual([run.thread]);
      expect(t3.threads[0]!.messages[0]!.text).toBe(request.prompt);
      expect(await second.status(run)).toBe("running");
      expect((await second.start(request)).worktree).toBe(t3.threads[0]!.worktreePath);
      setSystemTime();
      if (done) {
        expect(crashed).toBe(false);
        expect(step).toBeGreaterThan(3);
        break;
      }
    }
  }
});

test("starts at the same time launch each item once, and a failed one holds up nobody", async () => {
  const t3 = setup();
  const driver = t3.open();
  const bad = driver.start({ ...request, workItem: { id: 1, title: "Bad" }, repo: "../shop" });
  const same = [driver.start(request), driver.start(request)];
  const other = driver.start({ ...request, workItem: { id: 8, title: "Fix totals" } });
  await expect(bad).rejects.toThrow("Invalid GitHub repository");
  const [a, b] = await Promise.all(same);
  expect(a).toEqual(b!);
  expect((await other).branch).toBe("plu/8-fix-totals");
  expect(t3.launches()).toBe(2);
});

test("an item with a run by another agent is refused", async () => {
  const driver = setup().open();
  await driver.start(request);
  const reviewer = { ...request.agent, name: "reviewer" };
  await expect(driver.start({ ...request, agent: reviewer })).rejects.toThrow("a run by engineer");
});

test("a run without a thread takes over only its own thread, and waits when T3 is unsure", async () => {
  const t3 = setup();
  const driver = t3.open();
  t3.onCall = (args) => (args[1] === "start" ? fails("The server is restarting") : undefined);
  await expect(driver.start(request)).rejects.toThrow("restarting");
  await expect(driver.start(request)).rejects.toThrow("may still be starting");
  const launches = t3.launches();

  t3.onCall = (args) => (args[1] === "list" ? fails("Could not reach the server") : undefined);
  await expect(driver.start(request)).rejects.toThrow("Could not reach");
  expect(t3.launches()).toBe(launches);

  const thread = { activeRunId: "run:1", worktreePath: null, messages: [], status: "preparing" };
  const mine = { ...thread, title: "plu/7 Fix totals", createdAt: "2026-01-01" };
  driver.db.run("INSERT INTO work_item_runs(item,thread,ended) VALUES(99,'mcp:old','over')");
  t3.threads.push(
    { ...mine, threadId: "mcp:old", branch: "plu/7-fix-totals" },
    { ...mine, threadId: "mcp:item-70", branch: "plu/7-fix-totals", title: "plu/70 Fix totals" },
    { ...mine, threadId: "mcp:other", branch: "main" },
    { ...mine, threadId: "mcp:unsure", branch: null },
  );
  t3.onCall = () => {};
  await expect(driver.start(request)).rejects.toThrow("still preparing");
  expect(t3.launches()).toBe(launches);

  t3.threads.pop();
  pastTheLease();
  expect((await driver.start(request)).thread).toBe("mcp:4");

  t3.threads.push({ ...mine, threadId: "mcp:never", title: "plu/8 Next", branch: "plu/8-next" });
  const next = await driver.start({ ...request, workItem: { id: 8, title: "Next" } });
  expect(next).toMatchObject({ thread: "mcp:6", started: expect.any(String) });
});

test("a start that T3 answers without a thread is an error", async () => {
  const t3 = setup();
  t3.onCall = (args) => (args[1] === "start" ? says({}) : undefined);
  await expect(t3.open().start(request)).rejects.toThrow("did not name the thread");
});

test("only one server at a time starts runs from a data folder", async () => {
  const t3 = setup();
  const first = t3.open();
  const run = await first.start(request);
  const second = t3.open({ lock: undefined }, true);
  const next = { ...request, workItem: { id: 8, title: "Next" } };
  t3.calls.length = 0;
  await expect(second.start(next)).rejects.toThrow(
    "Another server already starts agents from this data folder. Stop it first",
  );
  expect(t3.calls).toEqual([]);
  expect(await second.start(request)).toEqual(run);
  expect(await second.status(run)).toBe("running");
  first.lock.close();
  expect((await second.start(next)).thread).toBe("mcp:2");
});

test("a run another server saved while this one was still checking is returned as it is", async () => {
  const t3 = setup();
  const first = t3.open();
  let restarted = false;
  const fsType = async () => {
    if (restarted) return 0;
    restarted = true;
    await first.start(request);
    first.lock.close();
    pastTheLease();
    return 0;
  };
  expect((await t3.open({ fsType }, true).start(request)).thread).toBe("mcp:1");
  expect(t3.launches()).toBe(1);
});

test("a project that a stopped server was still registering is asked for once more", async () => {
  const t3 = setup();
  t3.onCall = (args) => {
    if (args[0] !== "project" || t3.calls.length > 1) return;
    t3.answer(args);
    return fails("Server request failed (invalid_request, trace 1).");
  };
  expect((await t3.open().start(request)).thread).toBe("mcp:1");
  const verbs = t3.calls.map(({ args }) => args.slice(0, 2).join(" "));
  expect(verbs.slice(0, 3)).toEqual(["project add", "project add", "thread start"]);
  expect(t3.launches()).toBe(1);
});

test("a launch that never reached T3 is made again after 90 seconds, on the same row", async () => {
  const t3 = setup();
  const driver = t3.open();
  const reviewer = { ...request, agent: { ...request.agent, name: "reviewer" } };
  t3.onCall = (args) => (args[1] === "start" ? fails("The server is restarting") : undefined);
  await expect(driver.start(request)).rejects.toThrow("restarting");
  t3.onCall = () => {};
  setSystemTime(new Date(Date.now() + 80000));
  await expect(driver.start(reviewer)).rejects.toThrow("may still be starting");
  pastTheLease();
  expect(await driver.start(reviewer)).toMatchObject({ id: 1, agent: "reviewer", thread: "mcp:1" });
});

test("T3's thread states read as running or settled, and anything unclear is an error", async () => {
  const t3 = setup();
  const driver = t3.open();
  const run = await driver.start(request);
  const thread = t3.threads[0]!;
  const read = (status: string, rest: Partial<Thread> = {}) => {
    Object.assign(thread, { activeRunId: null, pendingBackgroundTasks: undefined, status }, rest);
    return driver.status(run);
  };
  for (const status of ["preparing", "queued", "starting", "running", "waiting"])
    expect(await read(status)).toBe("running");
  for (const status of ["idle", "failed", "completed", "cancelled", "interrupted", "rolled_back"])
    expect(await read(status)).toBe("settled");
  expect(await read("completed", { activeRunId: "run:2" })).toBe("running");
  expect(await read("completed", { pendingBackgroundTasks: [{}] })).toBe("running");
  expect(await read("completed", { pendingBackgroundTasks: [] })).toBe("settled");

  await expect(read("hibernating")).rejects.toThrow("does not know");
  await expect(read("completed", { activeRunId: undefined })).rejects.toThrow("does not know");
  for (const answer of [
    { code: 0, out: "", err: "" },
    { code: 0, out: "{}", err: "" },
    fails("No running T3 Code server"),
    fails("Model small is no longer available"),
    fails(""),
  ]) {
    t3.onCall = () => answer;
    await expect(driver.status(run)).rejects.toThrow();
  }
  t3.onCall = () => {
    throw Error("t3 was stopped before it answered");
  };
  await expect(driver.status(run)).rejects.toThrow("stopped before");
  t3.onCall = () => {};
  expect(await read("completed")).toBe("settled");
  expect(logs().map(({ event }) => event)).toEqual(["driver.start"]);
});

test("a run whose thread is gone is dead, is logged once and makes room for a new one", async () => {
  const t3 = setup();
  const driver = t3.open();
  const run = await driver.start(request);
  t3.threads.length = 0;
  expect(await driver.status(run)).toBe("dead");
  expect(await driver.status(run)).toBe("dead");
  expect(logs()).toMatchObject([
    { event: "driver.start", run: run.id, item: 7, driver: "t3", harness: "claude" },
    { event: "driver.dead", run: run.id, cause: "thread gone" },
  ]);
  expect(JSON.stringify(logs())).not.toMatch(/totals|worktrees|repos/);
  git(join(t3.dir, "repos/orchard/shop"), "worktree", "remove", run.worktree!);
  git(join(t3.dir, "repos/orchard/shop"), "branch", "-D", run.branch);
  expect((await driver.start(request)).id).toBe(run.id + 1);
});

test("each harness starts on its own T3 provider, with the prompt on stdin only", async () => {
  const auth = { source: "subscription" as const };
  const start = async (harness: RunRequest["agent"]["harness"], providers?: string) => {
    const t3 = setup();
    await t3.open({ providers }).start({ ...request, agent: { name: "engineer", harness } });
    const call = t3.calls.find(({ args }) => args[1] === "start")!;
    expect(call.input).toBe(request.prompt);
    expect(JSON.stringify(t3.calls.map(({ args }) => args))).not.toContain(request.prompt);
    const project = join(t3.dir, "repos/orchard/shop");
    expect(call.args.slice(-3)).toEqual(["--json", project, "-"]);
    return call.args.slice(0, -3);
  };
  const common = ["thread", "start", "--title", "plu/7 Fix totals", "--branch", "plu/7-fix-totals"];
  common.push("--worktree", "origin/dev");
  expect(await start({ type: "claude", model: "small", reasoningLevel: "high", auth })).toEqual([
    ...common,
    ...["--provider", "claudeAgent", "--model", "small", "--option", "effort=high"],
  ]);
  expect(await start({ type: "codex", model: "mini", reasoningLevel: "low", auth })).toEqual([
    ...common,
    ...["--provider", "codex", "--model", "mini", "--option", "reasoningEffort=low"],
  ]);
  const named = " claude =work , omp= local ";
  expect(await start({ type: "claude", model: "small", auth }, named)).toEqual([
    ...common,
    ...["--provider", "work", "--model", "small"],
  ]);
  expect(await start({ type: "omp", model: "tiny", reasoningLevel: "low", auth }, named)).toEqual([
    ...common,
    ...["--provider", "local", "--model", "tiny", "--option", "thinking=low"],
  ]);
});

test("a start that cannot run as defined is refused before T3 is asked anything", async () => {
  const t3 = setup();
  const good = request.agent.harness;
  const refused = (change: object, options = {}) =>
    t3
      .open(options)
      .start({ ...request, agent: { name: "engineer", harness: { ...good, ...change } } });
  await expect(refused({ type: "omp" })).rejects.toThrow("harness.type omp");
  await expect(refused({ type: undefined })).rejects.toThrow("harness.type");
  await expect(refused({ model: undefined })).rejects.toThrow("harness.model");
  await expect(refused({ auth: undefined })).rejects.toThrow("harness.auth.source");
  for (const source of ["apiKeySecret", "local"])
    await expect(refused({ auth: { source } })).rejects.toThrow("harness.auth.source");
  for (const shared of ["repos", "worktrees"]) {
    const fsType = async (path: string) => (path.endsWith(shared) ? 0x65735546 : 0);
    mkdirSync(join(t3.dir, shared), { recursive: true });
    const checked = join(t3.dir, shared === "repos" ? "repos/orchard/shop" : "worktrees/shop");
    await expect(refused({}, { fsType })).rejects.toThrow(checked + " is on a FUSE");
  }
  await expect(t3.open().start({ ...request, repo: "orchard/../shop" })).rejects.toThrow("Invalid");
  expect(t3.calls).toEqual([]);
  expect(readdirSync(join(t3.dir, "repos"))).toEqual([]);
});

test("a T3_PROVIDERS entry that cannot be read is refused by name before T3 is asked", async () => {
  const t3 = setup();
  for (const entry of ["claude", "claude=", "claud=work", "claude=my work", "claude=a=b"])
    await expect(t3.open({ providers: "codex=ok," + entry }).start(request)).rejects.toThrow(
      `T3_PROVIDERS entry "${entry}" is not omp, claude or codex=<instance>`,
    );
  expect(t3.calls).toEqual([]);
  expect((await t3.open({ providers: " " }).start(request)).thread).toBe("mcp:1");
});

test("a clone or a worktree that would land on a FUSE share through a link is refused", async () => {
  for (const linked of ["repos/orchard", "worktrees/shop"]) {
    const t3 = setup();
    const share = join(t3.dir, "share");
    mkdirSync(share);
    mkdirSync(dirname(join(t3.dir, linked)));
    symlinkSync(share, join(t3.dir, linked));
    const fsType = async (path: string) => (path.endsWith("share") ? 0x65735546 : 0);
    await expect(t3.open({ fsType }).start(request)).rejects.toThrow("is on a FUSE share");
    expect(t3.calls).toEqual([]);
    expect(readdirSync(share)).toEqual([]);
    expect(existsSync(join(t3.dir, "repos/orchard/shop"))).toBe(false);
  }
});

test("nothing starts when T3 does not take the clone as a project", async () => {
  const t3 = setup();
  for (const [answer, tries] of [
    ["Could not reach the server", 1],
    ["database is locked", 5],
  ] as const) {
    t3.calls.length = 0;
    t3.onCall = () => fails(answer);
    await expect(t3.open().start(request)).rejects.toThrow(answer);
    expect(t3.calls.map(({ args }) => args[0])).toEqual(Array(tries).fill("project"));
  }
});

test("one clone serves a repository however its name is written, and is fetched each time", async () => {
  const t3 = setup();
  const driver = t3.open();
  const missing = { ...request, repo: "orchard/none" };
  await expect(driver.start(missing)).rejects.toThrow("does not exist");
  expect(readdirSync(join(t3.dir, "repos"))).toEqual(["orchard"]);
  expect(readdirSync(join(t3.dir, "repos/orchard"))).toEqual([]);

  await driver.start(request);
  git(join(root, "seed"), "commit", "-q", "--allow-empty", "-m", "newer");
  git(join(root, "seed"), "push", "-q", "origin", "HEAD:dev");
  const next = { ...request, workItem: { id: 8, title: "Next" }, repo: "Orchard/Shop" };
  const { worktree } = await driver.start(next);
  expect(git(worktree!, "log", "-1", "--format=%s")).toBe("newer");
  expect(readdirSync(join(t3.dir, "repos/orchard"))).toEqual(["shop"]);
  expect(readdirSync(join(t3.dir, "repos"))).toEqual(["orchard"]);
});

test("a worktree T3 names late is waited for, and picked up later when it takes too long", async () => {
  const t3 = setup();
  const driver = t3.open();
  t3.hideWorktrees = true;
  let reads = 0;
  t3.onCall = (args) => {
    if (args[1] === "show") t3.hideWorktrees = ++reads < 4;
  };
  expect((await driver.start(request)).worktree).toBe(join(t3.worktrees, "mcp-1"));

  t3.hideWorktrees = true;
  t3.onCall = () => {};
  const next = { ...request, workItem: { id: 8, title: "Next" } };
  const impatient = t3.open({ ms: { ...quick, worktree: 200 } });
  const run = await impatient.start(next);
  expect(run.worktree).toBeNull();
  t3.hideWorktrees = false;
  await driver.status(run);
  expect((await driver.start(next)).worktree).toBe(join(t3.worktrees, "mcp-2"));

  t3.onCall = (args) => (args[1] === "show" ? fails("Could not reach the server") : undefined);
  const last = await impatient.start({ ...request, workItem: { id: 9, title: "Last" } });
  expect(last).toMatchObject({ thread: "mcp:3", worktree: null });

  t3.hideWorktrees = true;
  t3.onCall = (args) => {
    if (args[1] !== "show") return;
    Object.assign(t3.threads.at(-1)!, { status: "failed", activeRunId: null });
  };
  const broken = await t3.open().start({ ...request, workItem: { id: 10, title: "Broken" } });
  expect(broken).toMatchObject({ thread: "mcp:4", worktree: null });
});

test("a read that never answers is cut off, by start and by status", async () => {
  const t3 = setup();
  t3.onCall = (args, signal) => (args[1] === "show" ? hang(signal) : undefined);
  const from = performance.now();
  const run = await t3.open({ ms: { ...quick, worktree: 200 } }).start(request);
  expect(run).toMatchObject({ thread: "mcp:1", worktree: null });
  const brief = t3.open({ ms: { ...quick, call: 100 } });
  await expect(brief.status(run)).rejects.toThrow("stopped");
  await expect(brief.events(run).next()).rejects.toThrow("stopped");
  expect(performance.now() - from).toBeLessThan(8000);
});

test("a message goes over stdin, and only a locked database is tried again", async () => {
  const t3 = setup();
  const driver = t3.open();
  const run = await driver.start(request);
  t3.calls.length = 0;
  const locked = fails("SQLiteError: database is locked");
  t3.onCall = () => (t3.calls.length < 3 ? locked : undefined);
  const from = performance.now();
  await t3.open({ ms: { ...quick, retry: 50 } }).send(run, "Also fix the tax");
  expect(performance.now() - from).toBeGreaterThanOrEqual(90);
  expect(t3.threads[0]!.messages.at(-1)).toMatchObject({ role: "user", text: "Also fix the tax" });
  const call = { args: ["thread", "send", "mcp:1", "-"], input: "Also fix the tax" };
  expect(t3.calls).toEqual([call, call, call]);

  t3.calls.length = 0;
  t3.onCall = () => locked;
  await expect(driver.send(run, "Hello")).rejects.toThrow("database is locked");
  expect(t3.calls).toHaveLength(5);
  t3.calls.length = 0;
  t3.onCall = () => fails("Thread mcp:1 is waiting on 2 questions.");
  await expect(driver.send(run, "Hello")).rejects.toThrow("waiting on 2 questions");
  expect(t3.calls).toHaveLength(1);
});

test("stop is announced as missing and refused with a reason", async () => {
  const driver = setup().open();
  const run = await driver.start(request);
  expect(driver.capabilities.stop).toBe(false);
  await expect(driver.stop(run)).rejects.toThrow("Stop the thread in T3 Code");
});

test("events bring each finished message once, in order, until the run settles", async () => {
  const t3 = setup();
  const driver = t3.open();
  const run = await driver.start(request);
  const thread = t3.threads[0]!;
  const say = (text: string, role = "assistant") =>
    thread.messages.push({ role, text, runId: thread.activeRunId! });
  const rewrite = (from: string, text: string) =>
    void (thread.messages.find((message) => message.text === from)!.text = text);
  const become = (status: string, activeRunId: string | null) =>
    void Object.assign(thread, { status, activeRunId });
  const steps = [
    () => say("Look"),
    () => rewrite("Look", "Looking at the totals"),
    () => (say("Found it"), say("Fixing")),
    () => {},
    () => say("And the tax", "user"),
    () => (rewrite("Fixing", "Fixing the totals"), say("Done")),
    () => (become("running", "run:2"), say("Go on", "user"), say("Going")),
    () => become("waiting", null),
    () => become("running", "run:2"),
    () => (become("running", "run:3"), say("More", "user")),
    () => {
      thread.messages.splice(-3);
      become("running", "run:4");
      say("Go on", "user");
      say("Going again");
    },
    () => say("Later"),
    () => {
      thread.messages.splice(-2);
      say("No, stop", "user");
      say("Stopped");
    },
    () => become("completed", null),
  ];
  const reads: number[] = [];
  t3.onCall = (args) => {
    if (args[1] === "show" && reads.push(performance.now()) > 1) steps.shift()!();
  };
  const seen: RunEvent[] = [];
  for await (const event of driver.events(run)) seen.push(event);
  const assistant = (text: string) => ({ type: "message", role: "assistant", text });
  const user = (text: string) => ({ type: "message", role: "user", text });
  expect(seen as object[]).toEqual([
    user(request.prompt),
    { type: "status", status: "running" },
    assistant("Looking at the totals"),
    assistant("Found it"),
    assistant("Fixing the totals"),
    user("And the tax"),
    assistant("Done"),
    user("Go on"),
    assistant("Going"),
    user("More"),
    user("Go on"),
    assistant("Going again"),
    user("No, stop"),
    assistant("Stopped"),
    { type: "status", status: "settled" },
  ]);
  const gaps = reads.slice(1).map((at, i) => at - reads[i]!);
  expect(Math.min(...gaps)).toBeGreaterThanOrEqual(15);
  t3.onCall = () => {};

  t3.threads.length = 0;
  const rest = [];
  for await (const event of driver.events(run)) rest.push(event);
  expect(rest).toEqual([{ type: "status", status: "dead" }]);
});

test("a reader that leaves while T3 is quiet stops the reads at once", async () => {
  const t3 = setup();
  const driver = t3.open({ ms: { ...quick, poll: 60000 } });
  const events = driver.events(await driver.start(request));
  await events.next();
  await events.next();
  const waiting = events.next();
  await Bun.sleep(20);
  const reads = t3.calls.length;
  const from = performance.now();
  await events.return!();
  expect(await waiting).toEqual({ done: true, value: undefined });
  expect(performance.now() - from).toBeLessThan(1000);
  expect(t3.calls).toHaveLength(reads);
});

test("a reader that leaves cuts off the read or the retry it is waiting on", async () => {
  const t3 = setup();
  const driver = t3.open({ ms: { ...quick, call: 30000, retry: 30000 } });
  const run = await driver.start(request);
  for (const stuck of [hang, async () => fails("database is locked")]) {
    let signal: AbortSignal | undefined;
    t3.onCall = (_args, given) => stuck((signal = given));
    const events = driver.events(run);
    const waiting = events.next();
    await Bun.sleep(20);
    const from = performance.now();
    await events.return!();
    expect(await waiting).toEqual({ done: true, value: undefined });
    expect(performance.now() - from).toBeLessThan(5000);
    expect(signal!.aborted).toBe(true);
  }
});

test("a worktree goes only when its run is over and nothing in it would be lost", async () => {
  const t3 = setup();
  const driver = t3.open();
  const run = await driver.start(request);
  const path = run.worktree!;
  expect(await driver.remove(run)).toContain("still running");
  Object.assign(t3.threads[0]!, { status: "completed", activeRunId: null });

  await Bun.write(join(path, "notes.txt"), "draft");
  expect(await driver.remove(run)).toContain("may not be committed");
  git(path, "add", "notes.txt");
  expect(await driver.remove(run)).toContain("may not be committed");
  git(path, "commit", "-q", "-m", "notes");
  expect(await driver.remove(run)).toContain("never pushed");
  expect(existsSync(join(path, "notes.txt"))).toBe(true);
  git(path, "push", "-q", "origin", "HEAD");
  git(path, "worktree", "lock", path);
  expect(await driver.remove(run)).toContain("locked");
  expect((await driver.start(request)).ended).toBeNull();

  git(path, "worktree", "unlock", path);
  expect(await driver.remove(run)).toBeUndefined();
  expect(existsSync(path)).toBe(false);
  expect(driver.db.query("SELECT ended FROM work_item_runs").get()).not.toEqual({ ended: null });
  expect(await driver.remove(run)).toBeUndefined();
});
