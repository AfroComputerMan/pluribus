import { afterAll, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { branchName, execute, refuseFuse, removeWorktree } from "./worktrees";

const root = realpathSync(mkdtempSync(join(tmpdir(), "worktrees-")));
afterAll(() => rmSync(root, { recursive: true }));

test("a branch name holds the item and what is left of its title", () => {
  for (const [title, branch] of [
    ["Fix totals", "plu/7-fix-totals"],
    ["  Fix: the `totals`!! (v2) -- ", "plu/7-fix-the-totals-v2"],
    ["Größe in Übersicht", "plu/7-gr-e-in-bersicht"],
    ["修正合计", "plu/7"],
    ["???", "plu/7"],
    ["../../etc --force", "plu/7-etc-force"],
    ["a".repeat(60), "plu/7-" + "a".repeat(40)],
    ["a".repeat(39) + " tail", "plu/7-" + "a".repeat(39)],
  ])
    expect(branchName({ id: 7, title: title! })).toBe(branch!);
  expect(branchName({ id: 8, title: "Fix totals" })).toBe("plu/8-fix-totals");
});

test("a folder on a FUSE share is refused, also behind a link or before it exists", async () => {
  const [disk, share] = [join(root, "disk"), join(root, "share")];
  mkdirSync(disk);
  mkdirSync(share);
  symlinkSync(share, join(disk, "link"));
  symlinkSync("../share/later", join(disk, "dangling"));
  const type = async (path: string) => (path.startsWith(share) ? 0x65735546 : 0xef53);
  for (const path of [
    share,
    "share/new/repos",
    "disk/link",
    "disk/link/new",
    "disk/dangling/new",
  ]) {
    const full = join(root, path.replace(root, ""));
    await expect(refuseFuse(full, type)).rejects.toThrow(full + " is on a FUSE share");
  }
  await refuseFuse(join(disk, "new/repos"), type);
  await refuseFuse(root);
});

test("a command gets its input on stdin and is killed when its time is up", async () => {
  const text = "line\n" + "x".repeat(200000);
  expect(await execute(["cat"], AbortSignal.timeout(5000), text)).toMatchObject({ out: text });
  const from = performance.now();
  await expect(execute(["sleep", "20"], AbortSignal.timeout(50))).rejects.toThrow("stopped before");
  await expect(execute(["sleep", "20"], AbortSignal.abort())).rejects.toThrow();
  expect(performance.now() - from).toBeLessThan(5000);
});

test("a worktree with an ignored file stays, and ignored folders do not hold it back", async () => {
  const [main, path] = [join(root, "main"), join(root, "tree")];
  const git = async (cwd: string, ...args: string[]) => {
    const who = ["-c", "user.name=Sam", "-c", "user.email=sam@example.org"];
    const cmd = ["git", "-C", cwd, ...who, "-c", "commit.gpgsign=false", ...args];
    expect(await execute(cmd, AbortSignal.timeout(20000))).toMatchObject({ code: 0 });
  };
  await git(root, "init", "-q", main);
  await Bun.write(join(main, ".gitignore"), ".env\nnode_modules/\n");
  await Bun.write(join(main, "a.txt"), "a");
  await git(main, "add", ".");
  await git(main, "commit", "-q", "-m", "start");
  await git(main, "update-ref", "refs/remotes/origin/dev", "HEAD");
  await git(main, "worktree", "add", "-q", path);
  const dirty = "Its worktree has files that are not committed";

  await git(path, "mv", "a.txt", "b.txt");
  expect(await removeWorktree(path)).toBe(dirty);
  await git(path, "mv", "b.txt", "a.txt");
  await Bun.write(join(path, "a.txt"), "changed");
  expect(await removeWorktree(path)).toBe(dirty);
  await git(path, "checkout", "-q", "a.txt");

  for (const hide of ["assume-unchanged", "skip-worktree"]) {
    await git(path, "update-index", "--" + hide, "a.txt");
    await Bun.write(join(path, "a.txt"), "local edit");
    expect(await removeWorktree(path)).toBe(
      "Its worktree has files whose changes Git is told to hide",
    );
    expect(await Bun.file(join(path, "a.txt")).text()).toBe("local edit");
    await git(path, "update-index", "--no-" + hide, "a.txt");
    await git(path, "checkout", "-q", "a.txt");
  }

  await Bun.write(join(path, "node_modules/dep/index.js"), "");
  await Bun.write(join(path, "conf/.env"), "KEY=1");
  expect(await removeWorktree(path)).toBe("Its worktree has the ignored file conf/.env");
  expect(existsSync(join(path, "conf/.env"))).toBe(true);
  unlinkSync(join(path, "conf/.env"));
  expect(await removeWorktree(path)).toBeUndefined();
  expect(existsSync(path)).toBe(false);
});

test("a stopped command takes its children with it and leaves nothing on the signal", async () => {
  const from = performance.now();
  const script = ["sh", "-c", "sleep 20 & sleep 20"];
  await expect(execute(script, AbortSignal.timeout(50))).rejects.toThrow("sh was stopped before");
  expect(performance.now() - from).toBeLessThan(5000);

  const controller = new AbortController();
  const added = spyOn(controller.signal, "addEventListener");
  const removed = spyOn(controller.signal, "removeEventListener");
  await execute(["true"], controller.signal);
  expect(removed.mock.calls.length).toBe(added.mock.calls.length);
  const made = join(root, "made");
  await expect(execute(["touch", made], AbortSignal.abort())).rejects.toThrow("touch was stopped");
  expect(existsSync(made)).toBe(false);
});
