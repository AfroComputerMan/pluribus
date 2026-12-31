import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import type { Agent, Driver, RunEvent, RunRef, RunRequest, RunStatus } from "./driver";
import { log } from "./log";
import { workItemRuns, type Row } from "./run-store";
import {
  branchName,
  clone,
  clonePath,
  execute,
  readType,
  refuseFuse,
  removeWorktree,
} from "./worktrees";

const live = ["preparing", "queued", "starting", "running", "waiting"];
const ended = ["idle", "failed", "completed", "cancelled", "interrupted", "rolled_back"];
const reasoning = { claude: "effort", codex: "reasoningEffort", omp: "thinking" };

type Thread = {
  status: string;
  activeRunId: string | null;
  pendingBackgroundTasks?: unknown[];
  branch: string | null;
  worktreePath: string | null;
};
type Message = { role: string; text: string; runId: string | null };
type Listed = { threadId: string; title: string };
type Call = { input?: string; signal?: AbortSignal };

const sleep = (time: number, signal: AbortSignal) =>
  setTimeout(time, undefined, { signal }).catch(() => {});

const same = (now: Message | undefined, then: Message) =>
  now?.runId === then.runId && now.text === then.text;

function providerNames(setting: string) {
  const entries = setting.trim() ? setting.split(",") : [];
  return Object.fromEntries(
    entries.map((entry) => {
      const [, type, name] = /^\s*(omp|claude|codex)\s*=\s*([^\s=]+)\s*$/.exec(entry) ?? [];
      if (!type)
        throw Error(`T3_PROVIDERS entry "${entry}" is not omp, claude or codex=<instance>`);
      return [type, name];
    }),
  );
}

function modelFlags({ type, model, reasoningLevel, auth }: Agent["harness"], providers: string) {
  if (auth?.source !== "subscription")
    throw Error("T3 only runs agents on a signed-in plan. Set harness.auth.source: subscription");
  const instances: Record<string, string | undefined> = {
    claude: "claudeAgent",
    codex: "codex",
    ...providerNames(providers),
  };
  const instance = type && instances[type];
  if (!instance) throw Error(`No T3 provider for harness.type ${type}. Name one in T3_PROVIDERS`);
  if (!model) throw Error("T3 needs a model. Set harness.model");
  const option = reasoningLevel ? ["--option", `${reasoning[type]}=${reasoningLevel}`] : [];
  return ["--provider", instance, "--model", model, ...option];
}

export function t3Driver(
  db: Database,
  data: string,
  {
    providers = process.env.T3_PROVIDERS ?? "",
    worktrees = join(process.env.T3CODE_HOME || join(homedir(), ".t3"), "worktrees"),
    run = execute,
    ms = { call: 60000, retry: 2000, poll: 4000, worktree: 30000 },
    fsType = readType,
    remote = "https://github.com/",
    lock = new Database(join(data, "driver.lock")),
  } = {},
): Driver & { remove(run: RunRef): Promise<string | undefined> } {
  const runs = workItemRuns(db);
  const repos = join(data, "repos");

  async function t3(args: string[], { input, signal }: Call = {}) {
    const limit = AbortSignal.timeout(ms.call);
    const stop = signal ? AbortSignal.any([limit, signal]) : limit;
    for (let attempt = 1; ; attempt++) {
      const { code, out, err } = await run(["t3", ...args], stop, input);
      if (!code) return out;
      if (attempt === 5 || !err.includes("database is locked"))
        throw Error(err || `t3 ${args[0]} ${args[1]} failed`);
      await sleep(ms.retry, stop);
    }
  }

  async function show(thread: string, count = 0, signal?: AbortSignal) {
    const args = ["thread", "show", "--messages", String(count), "--json", thread];
    return JSON.parse(await t3(args, { signal })) as { thread: Thread; messages: Message[] };
  }

  async function look(ref: RunRef, count?: number, signal?: AbortSignal) {
    let answer;
    try {
      answer = await show(ref.thread, count, signal);
    } catch (error) {
      if (!String(error).includes(`Thread ${ref.thread} is no longer available`)) throw error;
      if (runs.end(ref.id)) log("driver.dead", { run: ref.id, cause: "thread gone" });
      return { status: "dead" as const, messages: [] };
    }
    const { status, activeRunId, pendingBackgroundTasks, worktreePath } = answer.thread;
    if (activeRunId === undefined || ![...live, ...ended].includes(status))
      throw Error("T3 answered with a thread state this driver does not know");
    if (worktreePath) runs.placed(ref.id, worktreePath);
    const busy = live.includes(status) || activeRunId || pendingBackgroundTasks?.length;
    const unfinished = activeRunId
      ? answer.messages.findLastIndex((m) => m.role === "assistant" && m.runId === activeRunId)
      : -1;
    return {
      status: busy ? ("running" as const) : ("settled" as const),
      messages: unfinished < 0 ? answer.messages : answer.messages.slice(0, unfinished),
    };
  }

  async function find({ item, branch }: Row, project: string) {
    const list = await t3(["thread", "list", "--project", project, "--json"]);
    for (const { threadId, title } of JSON.parse(list) as Listed[]) {
      if (!title.startsWith(`plu/${item} `) || runs.known(threadId)) continue;
      const { thread } = await show(threadId);
      if (!thread.branch) throw Error("T3 is still preparing this run. Ask again");
      if (thread.branch === branch) return threadId;
    }
  }

  async function launch({ workItem, agent, repo, base, prompt }: RunRequest) {
    const { id: item, title } = workItem;
    let row = runs.open(item);
    if (!row?.thread) {
      const flags = modelFlags(agent.harness, providers);
      await refuseFuse(clonePath(repos, repo), fsType);
      await refuseFuse(join(worktrees, basename(clonePath(repos, repo))), fsType);
      try {
        if (!lock.inTransaction) lock.run("BEGIN EXCLUSIVE");
      } catch (cause) {
        const taken = "Another server already starts agents from this data folder. Stop it first";
        throw Error(taken, { cause });
      }
      row = runs.reserve({ item, driver: "t3", agent: agent.name, branch: branchName(workItem) });
      if (!row.thread) {
        const prepare = async () => {
          const project = await clone(repos, repo, remote);
          await t3(["project", "add", "--title", repo, project]).catch((error) => {
            if (!String(error).includes("project already exists")) throw error;
          });
          return project;
        };
        const project = await prepare().catch(prepare);
        let thread = row.started ? await find(row, project) : undefined;
        if (!thread) {
          if (!runs.launching(row.id, agent.name))
            throw Error("T3 may still be starting this run. Ask again in a minute");
          const name = ["--title", `plu/${item} ${title}`, "--branch", row.branch];
          const args = [...name, "--worktree", "origin/" + base, ...flags, "--json", project, "-"];
          const started = await t3(["thread", "start", ...args], { input: prompt });
          thread = JSON.parse(started).threadId;
          if (typeof thread !== "string") throw Error("T3 did not name the thread it started");
        }
        runs.launched(row.id, thread);
        const harness = agent.harness.type;
        log("driver.start", { run: row.id, item, driver: "t3", harness, thread });
        await waitForWorktree(runs.get(row.id) as RunRef).catch(() => {});
        row = runs.get(row.id);
      }
    }
    if (row.agent !== agent.name) throw Error(`Item ${item} already has a run by ${row.agent}`);
    return row as RunRef;
  }

  async function waitForWorktree(ref: RunRef) {
    const signal = AbortSignal.timeout(ms.worktree);
    while ((await look(ref, 0, signal)).status === "running" && !runs.get(ref.id).worktree)
      await sleep(ms.poll / 4, signal);
  }

  async function* follow(ref: RunRef, left: AbortSignal): AsyncGenerator<RunEvent, undefined> {
    let delivered: Message[] = [];
    let before: RunStatus | undefined;
    while (!left.aborted) {
      const read = await look(ref, 100000, left).catch((error) => {
        if (!left.aborted) throw error;
      });
      if (!read) return;
      const { status, messages } = read;
      let from = 0;
      while (from < delivered.length && same(messages[from], delivered[from]!)) from++;
      for (const { role, text } of messages.slice(from)) yield { type: "message", role, text };
      if (from < messages.length) delivered = messages;
      if (status !== before) yield { type: "status", status };
      if (status !== "running") return;
      before = status;
      await sleep(ms.poll, left);
    }
  }

  let queue: Promise<unknown> = Promise.resolve();
  const status = async (ref: RunRef) => (await look(ref)).status;
  return {
    capabilities: { stop: false },
    start(request) {
      const next = queue.then(() => launch(request));
      queue = next.catch(() => {});
      return next;
    },
    async send(ref, text) {
      await t3(["thread", "send", ref.thread, "-"], { input: text });
    },
    async stop() {
      throw Error("T3's command line can't interrupt a turn. Stop the thread in T3 Code");
    },
    status,
    events(ref) {
      const left = new AbortController();
      const events = follow(ref, left.signal);
      return {
        [Symbol.asyncIterator]() {
          return this;
        },
        next: () => events.next(),
        return() {
          left.abort();
          return events.return(undefined);
        },
      };
    },
    async remove(ref) {
      if ((await status(ref)) === "running") return "Its agent is still running";
      const { worktree } = runs.get(ref.id);
      if (!worktree) return "T3 has not named its worktree";
      const kept = await removeWorktree(worktree).catch((error: Error) => error.message);
      if (!kept) runs.end(ref.id);
      return kept;
    },
  };
}
