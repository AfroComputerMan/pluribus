import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { projects, checkTarget } from "./projects";
test("project tasks stay local by default and record transitions across restarts", async () => {
  const db = new Database();
  const board = projects(db);
  await board.perform({ kind: "project", repo: "", name: "Orchard" });
  await board.perform({
    kind: "task",
    github: false,
    project: 1,
    title: "Confirm totals",
    description: "Review tax",
  });
  await board.perform({
    kind: "update",
    id: 1,
    from: "Backlog",
    status: "Review",
    text: "Ready for checks",
  });
  await expect(
    board.perform({
      kind: "task",
      github: true,
      project: 1,
      title: "Stale consent",
      description: "",
    }),
  ).rejects.toThrow();
  await board.perform({ kind: "update", id: 1, text: "Another device" });
  await expect(
    board.perform({ kind: "update", id: 1, from: "Backlog", status: "Done", text: "Outdated" }),
  ).rejects.toThrow();
  const saved = projects(db).view(true).tasks[0];
  expect(saved.status).toBe("Review");
  expect(saved.updates.at(-2)?.text).toContain("Ready for checks");
  expect(saved.issue).toBeUndefined();
  await expect(board.perform({ kind: "mode", project: 1, github: true })).rejects.toThrow();
});

test("a repository added by name creates only a local board", async () => {
  const db = new Database();
  const board = projects(db);
  expect(board.view(true).projects).toEqual([]);
  const work = { kind: "project" as const, name: "Checkout", repo: "orchard/shop" };
  await expect(board.perform({ ...work, repo: "orchard/../shop" })).rejects.toThrow();
  await board.perform(work);
  expect(projects(db).view(true).projects).toEqual([
    { id: 1, name: "Checkout", repo: "orchard/shop", github: false },
  ]);
  await expect(board.perform({ kind: "mode", project: 1, github: true })).rejects.toThrow();
});

test("a manual board move survives source refresh without rewriting the live stage", async () => {
  const db = new Database();
  const board = projects(db);
  const live = {
    id: "7",
    title: "Receipt",
    stage: "Engineering",
    events: [],
    branch: "issue-7-receipt",
    ci: "PENDING",
  };
  await board.perform({ kind: "project", repo: "", name: "Shop" });
  await board.perform({
    kind: "task",
    github: false,
    project: 1,
    title: "Receipt followup",
    description: "",
  });
  await board.perform({ kind: "link", id: 1, run: live.id });
  await board.perform({ kind: "move", run: live.id, from: "In progress", status: "Done" }, live);
  const reopened = projects(db);
  const tasks = reopened.view(true).tasks;
  expect(tasks[0].run).toEqual(live.id);
  expect(reopened.cards([{ ...live, ci: "SUCCESS" }], tasks)?.[0]).toMatchObject({
    status: "Done",
    stage: "Engineering",
    ci: "SUCCESS",
    branch: live.branch,
  });
  await reopened.perform({ kind: "move", run: live.id, from: "Done", status: "Auto" }, live);
  expect(reopened.cards([live], tasks)?.[0].status).toBe("In progress");
  await reopened.perform({ kind: "link", id: 1, run: "" });
  expect(reopened.view(true).tasks[0].run).toBeUndefined();
});

test("private organization registration targets one repository and rejects an unrelated callback", async () => {
  const board = projects(new Database(), "orchard/shop");
  const reg = board.registration("https://board.example", () => true);
  expect(reg.repository).toBe("orchard/shop");
  expect(JSON.parse(reg.manifest)).toMatchObject({
    public: false,
    url: "https://board.example",
    hook_attributes: { active: false, url: "https://board.example/github/webhook" },
    default_permissions: { issues: "write" },
    setup_url: "https://board.example/?installed=github#settings",
    redirect_url: "https://board.example/github/callback",
  });
  expect(
    (
      await board.callback(
        new URL("https://board.example/github/callback?state=wrong&code=example"),
      )
    ).status,
  ).toBe(400);
  expect(() => projects(new Database(), "../shop")).toThrow();
});

test("with a webhook address the App asks for what the connector uses, and its secret is saved", async () => {
  const hook = "https://hooks.example/webhooks/github";
  for (const secret of ["made-up secret", null]) {
    const db = new Database();
    const board = projects(db, undefined, hook);
    const reg = board.registration("https://board.example", () => true);
    expect(JSON.parse(reg.manifest)).toEqual({
      name: "pluribus-factory",
      url: "https://board.example",
      redirect_url: "https://board.example/github/callback",
      public: false,
      hook_attributes: { active: true, url: hook },
      default_permissions: {
        contents: "write",
        issues: "write",
        pull_requests: "write",
        checks: "read",
        actions: "read",
        metadata: "read",
      },
      default_events: [
        "issues",
        "issue_comment",
        "pull_request",
        "pull_request_review",
        "check_suite",
        "workflow_run",
      ],
    });
    const app = { id: 3, pem: "made-up key", slug: "pluribus-factory", webhook_secret: secret };
    const fetched = spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(app));
    const back = "https://board.example/github/callback?code=example&state=" + reg.state;
    expect((await board.callback(new URL(back))).status).toBe(303);
    fetched.mockRestore();
    const reopened = projects(db);
    expect(reopened.login()).toBe("pluribus-factory[bot]");
    expect(reopened.webhookSecret()).toBe(secret);
    process.env.GITHUB_WEBHOOK_SECRET = "newer secret";
    expect(reopened.webhookSecret()).toBe("newer secret");
    delete process.env.GITHUB_WEBHOOK_SECRET;
  }
});

test("repository identity survives renames and missing protection always blocks writes", async () => {
  const lookup = async (name: string) => ({ id: name.endsWith("/store") ? 4 : 9, repo: name });
  await expect(checkTarget(["old/store"], "new/store", 4, lookup)).rejects.toThrow();
  await expect(checkTarget([], "new/app", 9, lookup)).rejects.toThrow();
  await expect(
    checkTarget(["old/store"], "new/app", 9, async () => {
      throw Error();
    }),
  ).rejects.toThrow();
  await checkTarget(["old/store"], "new/app", 9, lookup);
});
