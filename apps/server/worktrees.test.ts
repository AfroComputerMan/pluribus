import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { branchName, execute, refuseFuse } from "./worktrees";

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
