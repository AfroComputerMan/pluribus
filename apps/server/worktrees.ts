import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { readlink, realpath, statfs } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { repoName, type WorkItem } from "../../packages/protocol";

export async function execute(cmd: string[], signal: AbortSignal, input = "") {
  const stopped = () => Error(`${cmd[0]} was stopped before it answered`);
  if (signal.aborted) throw stopped();
  const proc = Bun.spawn(cmd, {
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdin: Buffer.from(input),
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  let killed = false;
  const kill = () => {
    try {
      process.kill(-proc.pid, "SIGKILL");
      killed = true;
    } catch {}
  };
  signal.addEventListener("abort", kill, { once: true });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]).finally(() => signal.removeEventListener("abort", kill));
  if (killed || proc.signalCode) throw stopped();
  return { code, out: out.trim(), err: err.trim() };
}

async function git(cwd: string, ...args: string[]) {
  const { code, out, err } = await execute(
    ["git", "-C", cwd, ...args],
    AbortSignal.timeout(600000),
  );
  if (code) throw Error(err || `git ${args[0]} failed`);
  return out;
}

export function branchName({ id, title }: Pick<WorkItem, "id" | "title">) {
  const words = title.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const slug = words.join("-").slice(0, 40).replace(/-$/, "");
  return `plu/${id}` + (slug && "-" + slug);
}

async function existing(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const parent = await existing(dirname(path));
  const target = await readlink(path).catch(() => undefined);
  return target === undefined ? parent : existing(resolve(parent, target));
}

const fuse = 0x65735546;
export const readType = async (path: string) => (await statfs(path)).type;
export async function refuseFuse(path: string, type = readType) {
  if ((await type(await existing(path))) === fuse)
    throw Error(`${path} is on a FUSE share, where git fails. Move it to a local disk`);
}

export function clonePath(repos: string, repo: string) {
  if (!repoName.test(repo)) throw Error("Invalid GitHub repository");
  return join(repos, repo.toLowerCase());
}

export async function clone(repos: string, repo: string, remote: string) {
  const path = clonePath(repos, repo);
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    const partial = mkdtempSync(join(dirname(path), ".clone-"));
    try {
      await git(partial, "clone", remote + repo + ".git", ".");
      renameSync(partial, path);
    } catch (error) {
      if (!existsSync(path)) throw error;
    } finally {
      rmSync(partial, { recursive: true, force: true });
    }
  }
  await git(path, "fetch", "--no-prune", "origin");
  return path;
}

export async function removeWorktree(path: string) {
  if (!existsSync(path)) return;
  const flags = ["--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=normal"];
  const entries = (await git(path, "status", ...flags)).split("\0").filter(Boolean);
  if (entries.some((entry) => !entry.startsWith("!! ")))
    return "Its worktree has files that are not committed";
  if (/^[Sa-z]/m.test(await git(path, "ls-files", "-v")))
    return "Its worktree has files whose changes Git is told to hide";
  const ignored = entries.find((entry) => !entry.endsWith("/"));
  if (ignored) return "Its worktree has the ignored file " + ignored.slice(3);
  if (!(await git(path, "for-each-ref", "--count=1", "--contains=HEAD", "refs/remotes")))
    return "Its worktree has a commit that was never pushed";
  await git(path, "worktree", "remove", path);
}
