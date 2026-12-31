import type { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import type { Agent, Driver, RunEvent, RunRef, RunRequest, RunStatus } from "./driver";
import { log } from "./log";
import { workItemRuns, type Row } from "./run-store";
import { branchName, clone, execute, readType, refuseFuse, removeWorktree } from "./worktrees";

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
type Message = { role: string; runId: string | null; text: string };
type Listed = { threadId: string; title: string; createdAt: string };

const sleep = (ms: number, signal?: AbortSignal) =>
  setTimeout(ms, undefined, { signal }).catch(() => {});

function modelFlags({ type, model, reasoningLevel, auth }: Agent["harness"], providers: string) {
  if (auth?.source !== "subscription")
    throw Error("T3 only runs agents on a signed-in plan. Set harness.auth.source: subscription");
  const instances: Record<string, string | undefined> = {
    claude: "claudeAgent",
    codex: "codex",
    ...Object.fromEntries(providers.split(",").map((pair) => pair.trim().split("="))),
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
    pause = sleep,
    fsType = readType,
    remote = "https://github.com/",
  } = {},
) {
  const runs = workItemRuns(db);
  const repos = join(data, "repos");

  async function t3(args: string[], input?: string) {
    const signal = AbortSignal.timeout(60000);
    for (let attempt = 1; ; attempt++) {
      const { code, out, err } = await run(["t3", ...args], signal, input);
      if (!code) return out;
      if (attempt === 5 || !err.includes("database is locked"))
        throw Error(err || `t3 ${args[0]} ${args[1]} failed`);
      await pause(2000, signal);
    }
  }

  async function show(thread: string, count = 0) {
    const answer = await t3(["thread", "show", "--messages", String(count), "--json", thread]);
    return JSON.parse(answer) as { thread: Thread; messages: Message[] };
  }

  async function look(ref: RunRef, count?: number) {
    let answer;
    try {
      answer = await show(ref.thread, count);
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
    const last = answer.messages.at(-1);
    const unfinished = activeRunId && last?.role === "assistant" && last.runId === activeRunId;
    return {
      status: busy ? ("running" as const) : ("settled" as const),
      messages: unfinished ? answer.messages.slice(0, -1) : answer.messages,
    };
  }

  async function find({ item, branch, started }: Row, project: string) {
    const list = await t3(["thread", "list", "--project", project, "--json"]);
    for (const { threadId, title, createdAt } of JSON.parse(list) as Listed[]) {
      if (!title.startsWith(`plu/${item} `) || createdAt < started) continue;
      const { thread } = await show(threadId);
      if (!thread.branch) throw Error("T3 is still preparing this run. Ask again");
      if (thread.branch === branch) return threadId;
    }
  }

  async function launch({ workItem, agent, repo, base, prompt }: RunRequest) {
    const { id: item, title } = workItem;
    let row = null as Row | null;
    if (!row?.thread) {
      const flags = modelFlags(agent.harness, providers);
      await refuseFuse(repos, fsType);
      await refuseFuse(worktrees, fsType);
      const project = await clone(repos, repo, remote);
      await t3(["project", "add", "--title", repo, project]).catch((error) => {
        if (!String(error).includes("project already exists")) throw error;
      });
      let thread = row && (await find(row, project));
      if (!row || !thread) {
        if (row) runs.end(row.id);
        row = runs.add({ item, driver: "t3", agent: agent.name, branch: branchName(workItem) });
        const place = ["--worktree", "origin/" + base, "--branch", row.branch];
        const args = [
          "--title",
          `plu/${item} ${title}`,
          ...place,
          ...flags,
          "--json",
          project,
          "-",
        ];
        thread = JSON.parse(await t3(["thread", "start", ...args], prompt)).threadId;
        if (typeof thread !== "string") throw Error("T3 did not name the thread it started");
      }
      runs.launched(row.id, thread);
      log("driver.start", { run: row.id, item, driver: "t3", harness: agent.harness.type, thread });
      await waitForWorktree({ ...row, thread }).catch(() => {});
      row = runs.get(row.id);
    }
    if (row.agent !== agent.name) throw Error(`Item ${item} already has a run by ${row.agent}`);
    return row as RunRef;
  }

  async function waitForWorktree(ref: RunRef) {
    for (let tries = 0; tries < 15 && !runs.get(ref.id).worktree; tries++) {
      if (tries) await pause(1000);
      await look(ref);
    }
  }

  async function* follow(ref: RunRef, left: AbortSignal): AsyncGenerator<RunEvent, undefined> {
    let seen = 0;
    let before: RunStatus | undefined;
    while (!left.aborted) {
      const { status, messages } = await look(ref, 100000);
      for (const { role, text } of messages.slice(seen)) yield { type: "message", role, text };
      seen = Math.max(seen, messages.length);
      if (status !== before) yield { type: "status", status };
      if (status !== "running") return;
      before = status;
      await pause(4000, left);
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
      await t3(["thread", "send", ref.thread, "-"], text);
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
  } satisfies Driver & { remove(run: RunRef): Promise<string | undefined> };
}
