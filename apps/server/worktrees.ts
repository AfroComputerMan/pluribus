import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { readlink, realpath, statfs } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { repoName, type WorkItem } from "../../packages/protocol";

export async function execute(cmd: string[], signal: AbortSignal, input = "") {
  const proc = Bun.spawn(cmd, {
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdin: Buffer.from(input),
    stdout: "pipe",
    stderr: "pipe",
    signal,
    killSignal: "SIGKILL",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (proc.signalCode) throw Error(`${cmd[0]} was stopped before it answered`);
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

export async function clone(repos: string, repo: string, remote: string) {
  if (!repoName.test(repo)) throw Error("Invalid GitHub repository");
  const path = join(repos, repo.toLowerCase());
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    const partial = mkdtempSync(join(repos, ".clone-"));
    try {
      await git(partial, "clone", remote + repo + ".git", ".");
      renameSync(partial, path);
    } finally {
      rmSync(partial, { recursive: true, force: true });
    }
  }
  await git(path, "fetch", "--no-prune", "origin");
  return path;
}

export async function removeWorktree(path: string) {
  if (!existsSync(path)) return;
  if (await git(path, "status", "--porcelain", "--untracked-files=normal"))
    return "Its worktree has files that are not committed";
  if (!(await git(path, "for-each-ref", "--count=1", "--contains=HEAD", "refs/remotes")))
    return "Its worktree has a commit that was never pushed";
  await git(path, "worktree", "remove", path);
}
