import type { Database } from "bun:sqlite";
import { createAppAuth } from "@octokit/auth-app";
import { repoName, type Action, type Workspace, type Frame, type Run } from "../../packages/protocol";

type Task = Workspace["tasks"][number];
type Project = Workspace["projects"][number];
type Credentials = {
  appId: number;
  privateKey: string;
  slug: string;
  webhookSecret?: string | null;
};
async function github(path: string, token?: string, body?: object, method = body ? "POST" : "GET") {
  const response = await fetch("https://api.github.com" + path, {
    headers: {
      Accept: "application/vnd.github+json",
      ...(token ? { Authorization: "Bearer " + token } : {}),
      "Content-Type": "application/json",
    },
    method,
    body: body ? JSON.stringify(body) : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw Error("GitHub request failed");
  return await response.json();
}
type Installation = { installation: number; id: number };
export async function resolveRepo(repo: string) {
  if (!repoName.test(repo)) throw Error("Invalid GitHub repository");
  const proc = Bun.spawn(["gh", "api", "repos/" + repo, "--jq", "[.id,.full_name]"], {
    stdout: "pipe",
    stderr: "ignore",
    timeout: 12000,
  });
  const output = await new Response(proc.stdout).text();
  if (await proc.exited) throw Error("Cannot verify repository");
  const [id, name] = JSON.parse(output);
  if (!Number.isSafeInteger(id) || id <= 0 || !repoName.test(name))
    throw Error("Invalid repository identity");
  return { id, repo: String(name) };
}
export async function checkTarget(
  protectedRepos: string[],
  repo: string,
  id: number,
  lookup = resolveRepo,
) {
  if (!protectedRepos.length || !Number.isSafeInteger(id) || id <= 0)
    throw Error("Missing repository protection");
  const target = await lookup(repo);
  if (target.id !== id || target.repo.toLowerCase() !== repo.toLowerCase())
    throw Error("Repository changed");
  for (const name of protectedRepos)
    if ((await lookup(name)).id === id) throw Error("Read-only repository");
}
export function projects(
  db: Database,
  repository = process.env.GITHUB_APP_REPOSITORY,
  hook = process.env.GITHUB_WEBHOOK_URL,
) {
  if (repository && !repoName.test(repository))
    throw Error("Expected GITHUB_APP_REPOSITORY=organization/repository");
  const [owner, repo] = repository?.split("/") ?? [];
  db.run(
    "CREATE TABLE IF NOT EXISTS projects(id INTEGER PRIMARY KEY,name TEXT UNIQUE COLLATE NOCASE,repo TEXT,github INTEGER DEFAULT 0)",
  );
  db.run(
    "CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY,project INTEGER,title TEXT,description TEXT,status TEXT,issue TEXT,updates TEXT)",
  );
  if (!db.query("SELECT 1 FROM pragma_table_info('tasks') WHERE name='type'").get())
    db.run("ALTER TABLE tasks ADD COLUMN type TEXT");
  if (!db.query("SELECT 1 FROM pragma_table_info('tasks') WHERE name='creating'").get())
    db.run("ALTER TABLE tasks ADD COLUMN creating INTEGER DEFAULT 0");
  db.run("CREATE TABLE IF NOT EXISTS positions(run TEXT PRIMARY KEY,status TEXT)");
  db.run("CREATE TABLE IF NOT EXISTS links(task INTEGER PRIMARY KEY,run TEXT)");
  db.run("CREATE TABLE IF NOT EXISTS github_app(id INTEGER PRIMARY KEY,settings TEXT)");
  const stored = db
    .query<{ settings: string }, []>("SELECT settings FROM github_app WHERE id=1")
    .get();
  let app: Credentials | undefined = stored && JSON.parse(stored.settings);
  let pending: { state: string; expires: number; valid: () => boolean } | undefined;
  let repositories: string[] = [];
  let connected = new Map<string, Installation>();
  let protectedRepos: string[] = [];
  let leftOut = new Set<number>();
  let loading = false,
    warning: string | undefined;
  const list = () =>
    db
      .query<Project, []>("SELECT * FROM projects ORDER BY id")
      .all()
      .map((p) => ({ ...p, github: !!p.github }));
  const permitted = (repo: string) =>
    protectedRepos.length > 0 &&
    connected.has(repo) &&
    (!repository || repository === repo) &&
    !protectedRepos.some((r) => r.toLowerCase() === repo.toLowerCase());
  async function authorize(repo: string, installation: Installation) {
    const guard = protectedRepos;
    await checkTarget(guard, repo, installation.id);
    if (guard !== protectedRepos || !permitted(repo) || connected.get(repo) !== installation)
      throw Error("Repository access changed");
  }
  async function installationToken(
    { installation, id }: Installation,
    permissions: Record<string, string>,
  ) {
    const { token } = await createAppAuth(app!)({
      type: "installation",
      installationId: installation,
      repositoryIds: [id],
      permissions,
    });
    return token;
  }
  const installed = (id: number) =>
    [...connected].find(([repo, installation]) => installation.id === id && permitted(repo));
  async function connect(id: number, issues: "read" | "write") {
    const found = installed(id);
    if (!app || !found) throw Error("GitHub App not installed");
    const [repo, installation] = found;
    const token = await installationToken(installation, { issues, pull_requests: "read" });
    return {
      async read(query: string, variables: object) {
        const [owner, name] = repo.split("/");
        const { data, errors } = await github("/graphql", token, {
          query,
          variables: { owner, name, ...variables },
        });
        if (errors || data?.repository?.databaseId !== id) throw Error("GitHub read failed");
        return data.repository;
      },
      async write(method: "POST" | "DELETE", path: string, body?: object) {
        await authorize(repo, installation);
        return await github("/repos/" + repo + path, token, body, method);
      },
    };
  }
  const tasks = () =>
    db
      .query<Omit<Task, "updates"> & { updates: string }, []>(
        "SELECT tasks.*,links.run FROM tasks LEFT JOIN links ON task=id ORDER BY id DESC",
      )
      .all()
      .map((t) => ({
        ...t,
        run: t.run || undefined,
        creating: !!t.creating,
        type: t.type || undefined,
        issue: t.issue || undefined,
        updates: JSON.parse(t.updates),
      }));
  function cards(runs: Run[], tasks: Task[]): Frame["cards"] {
    const positions = new Map(
      db
        .query<{ run: string; status: Task["status"] }, []>("SELECT * FROM positions")
        .all()
        .map((row) => [row.run, row.status]),
    );
    const linked = new Set(tasks.map((t) => t.run));
    const recent = runs
      .filter((r) => r.merged)
      .sort((a, b) => b.merged!.localeCompare(a.merged!))
      .slice(0, 12);
    return runs
      .filter((r) => !r.merged || recent.includes(r) || linked.has(r.id) || positions.has(r.id))
      .map((r) => {
        const status: Task["status"] = r.merged
          ? "Done"
          : r.waiting || r.parked || ["Review", "CI"].includes(r.stage)
            ? "Review"
            : ["Queued", "Intake"].includes(r.stage)
              ? "Backlog"
              : "In progress";
        const { id, title, stage, issue, pr, ci, branch, checks, note, noteAt, type } = r;
        return {
          id,
          title,
          stage,
          issue,
          pr,
          ci,
          branch,
          checks,
          note,
          noteAt,
          type,
          parked: r.parked,
          events: [],
          status: positions.get(id) ?? status,
        };
      });
  }
  function view(board: boolean): Workspace {
    return {
      projects: list(),
      tasks: board ? tasks() : [],
      repos: [...new Set([...protectedRepos, ...repositories, ...connected.keys()])].sort(),
      connected: [...connected.keys()].filter(permitted),
      protected: protectedRepos,
      install: app ? "https://github.com/apps/" + app.slug + "/installations/new" : undefined,
      loading,
      error: warning,
    };
  }
  async function refresh() {
    if (loading) return false;
    loading = true;

    warning = undefined;
    try {
      if (process.env.FACTORY_PATH && protectedRepos.length) {
        const proc = Bun.spawn(
          ["gh", "api", "--paginate", "user/repos?per_page=100", "--jq", ".[].full_name"],
          { stdout: "pipe", stderr: "ignore", timeout: 30000 },
        );
        const names = await new Response(proc.stdout).text();
        if (await proc.exited)
          warning = "Repository list unavailable. Check the server GitHub login.";
        else repositories = names.trim().split("\n").filter(Boolean);
      }
      if (app) {
        const auth = createAppAuth(app);
        const jwt = await auth({ type: "app" });
        const next = new Map<string, Installation>();
        const refused = new Set<number>();
        for (let page = 1; ; page++) {
          const installs = await github("/app/installations?per_page=100&page=" + page, jwt.token);
          for (const installation of installs) {
            if (
              installation.suspended_at ||
              installation.permissions?.issues !== "write" ||
              (repository && installation.account.login.toLowerCase() !== owner.toLowerCase())
            )
              continue;
            const token = await auth({
              type: "installation",
              installationId: installation.id,
              repositoryNames: repo ? [repo] : undefined,
            });
            for (let i = 1; ; i++) {
              const { repositories } = await github(
                "/installation/repositories?per_page=100&page=" + i,
                token.token,
              );
              for (const r of repositories)
                if (
                  (!repository || r.full_name.toLowerCase() === repository.toLowerCase()) &&
                  r.has_issues &&
                  !r.archived
                ) {
                  const target = repository ?? r.full_name;
                  try {
                    await checkTarget(protectedRepos, target, r.id);
                  } catch (error) {
                    if (repository || (error as Error).message !== "Read-only repository")
                      throw error;
                    refused.add(r.id);
                    continue;
                  }
                  next.set(target, { installation: installation.id, id: r.id });
                }
              if (repositories.length < 100) break;
            }
          }
          if (installs.length < 100) break;
        }
        connected = next;
        leftOut = refused;
        if (
          repository &&
          permitted(repository) &&
          !list().some((p) => p.repo.toLowerCase() === repository.toLowerCase())
        )
          db.run("INSERT OR IGNORE INTO projects(name,repo) VALUES(?,?)", [repository, repository]);
      }
      return true;
    } catch {
      connected.clear();
      warning = "Unable to verify GitHub repositories. Issue publishing is disabled.";
      return false;
    } finally {
      loading = false;
    }
  }
  function registration(origin: string, valid: () => boolean) {
    if (app) throw Error("App already registered");
    origin = new URL(origin).origin;
    const state = crypto.randomUUID();
    pending = { state, valid, expires: Date.now() + 600000 };
    return {
      state,
      repository,
      manifest: JSON.stringify({
        name: hook ? "pluribus-factory" : "Pluribus-" + state.slice(0, 8),
        url: origin,
        redirect_url: origin + "/github/callback",
        ...(repository ? { setup_url: origin + "/?installed=github#settings" } : {}),
        public: false,
        hook_attributes: { active: !!hook, url: hook || origin + "/github/webhook" },
        default_permissions: hook
          ? {
              contents: "write",
              issues: "write",
              pull_requests: "write",
              checks: "read",
              actions: "read",
              metadata: "read",
            }
          : { issues: "write" },
        default_events: hook
          ? [
              "issues",
              "issue_comment",
              "pull_request",
              "pull_request_review",
              "check_suite",
              "workflow_run",
            ]
          : [],
      }),
    };
  }
  async function callback(url: URL) {
    const code = url.searchParams.get("code");
    if (
      app ||
      !pending ||
      !pending.valid() ||
      pending.expires < Date.now() ||
      pending.state !== url.searchParams.get("state") ||
      !code
    )
      return new Response("Expired GitHub setup", { status: 400 });
    const { valid } = pending;
    pending = undefined;
    try {
      const data = await github(
        "/app-manifests/" + encodeURIComponent(code) + "/conversions",
        undefined,
        {},
      );
      if (
        !valid() ||
        !data.id ||
        !data.pem ||
        !data.slug ||
        (repository && data.owner?.login?.toLowerCase() !== owner.toLowerCase())
      )
        throw Error();
      const credentials = {
        appId: data.id,
        privateKey: data.pem,
        slug: data.slug,
        webhookSecret: data.webhook_secret,
      };
      db.run("INSERT INTO github_app VALUES(1,?)", [JSON.stringify(credentials)]);
      app = credentials;
      return new Response(null, {
        status: 303,
        headers: {
          Location: view(false).install!,
          "Referrer-Policy": "no-referrer",
          "Cache-Control": "no-store",
        },
      });
    } catch {
      return new Response("GitHub registration failed. Retry from Projects.", { status: 502 });
    }
  }
  async function perform(w: NonNullable<Action["work"]>, live?: Run) {
    const at = new Date().toISOString();
    switch (w.kind) {
      case "move":
        if (!live || live.id !== w.run || cards([live], [])?.[0]?.status !== w.from)
          throw Error("Status changed");
        if (w.status === "Auto") db.run("DELETE FROM positions WHERE run=?", [w.run]);
        else db.run("INSERT OR REPLACE INTO positions VALUES(?,?)", [w.run, w.status]);
        break;
      case "link": {
        const task = db
          .query<{ run: string | null }, [number]>(
            "SELECT run FROM tasks LEFT JOIN links ON task=id WHERE id=?",
          )
          .get(w.id);
        if (!task) throw Error();
        if ((task.run ?? "") === w.run) break;
        db.transaction(() => {
          if (w.run) db.run("INSERT OR REPLACE INTO links VALUES(?,?)", [w.id, w.run]);
          else db.run("DELETE FROM links WHERE task=?", [w.id]);
          db.run("UPDATE tasks SET updates=json_insert(updates,'$[#]',json(?)) WHERE id=?", [
            JSON.stringify({
              at,
              text: w.run ? "Linked run #" + w.run : "Unlinked run #" + task.run,
            }),
            w.id,
          ]);
        })();
        break;
      }
      case "refresh":
        await refresh();
        break;
      case "project":
        if (w.repo && !repoName.test(w.repo)) throw Error("Invalid GitHub repository");
        db.run("INSERT INTO projects(name,repo) VALUES (?,?)", [w.name, w.repo]);
        break;
      case "mode": {
        const p = list().find((p) => p.id === w.project);
        if (!p) throw Error("Unknown project");
        if (w.github) {
          const installation = connected.get(p.repo);
          if (!installation) throw Error("Install required");
          await authorize(p.repo, installation);
        }
        db.run("UPDATE projects SET github=? WHERE id=?", [Number(w.github), w.project]);
        break;
      }
      case "type":
        db.run("UPDATE tasks SET type=? WHERE id=?", [w.type, w.id]);
        break;
      case "task": {
        const p = list().find((p) => p.id === w.project);
        if (!p || p.github !== w.github) throw Error("Project settings changed");
        const id = Number(
          db.run(
            "INSERT INTO tasks(project,title,description,status,updates,type) VALUES(?,?,?,'Backlog',?,?)",
            [
              p.id,
              w.title,
              w.description,
              JSON.stringify([{ at, text: "Task created" }]),
              w.type ?? null,
            ],
          ).lastInsertRowid,
        );
        if (p.github) {
          try {
            const installation = connected.get(p.repo);
            if (!app || !installation || !permitted(p.repo)) throw Error();
            const token = await installationToken(installation, { issues: "write" });
            await authorize(p.repo, installation);
            if (!permitted(p.repo) || !list().some((row) => row.id === p.id && row.github))
              throw Error();
            db.run("UPDATE tasks SET creating=1 WHERE id=?", [id]);
            const result = await github("/repos/" + p.repo + "/issues", token, {
              title: w.title,
              body: w.description,
            });
            const issues = "https://github.com/" + p.repo + "/issues/";
            if (!result.html_url?.toLowerCase().startsWith(issues.toLowerCase())) throw Error();
            db.run("UPDATE tasks SET issue=?,creating=0 WHERE id=?", [result.html_url, id]);
          } catch {
            db.run("UPDATE tasks SET updates=json_insert(updates,'$[#]',json(?)) WHERE id=?", [
              JSON.stringify({
                at,
                text: "Saved locally. Issue creation could not be confirmed. Check GitHub before retrying.",
              }),
              id,
            ]);
          }
        }
        return id;
      }
      case "update": {
        const old = db
          .query<{ status: string }, [number]>("SELECT status FROM tasks WHERE id=?")
          .get(w.id);
        if (!old || ((w.status || w.from) && (!w.status || old.status !== w.from)))
          throw Error("Status changed");
        const text = [
          w.status && w.status !== old.status ? "Moved to " + w.status : "",
          w.text.trim(),
        ]
          .filter(Boolean)
          .join(" · ");
        if (text)
          db.run(
            "UPDATE tasks SET status=?,updates=json_insert(updates,'$[#]',json(?)) WHERE id=?",
            [w.status ?? old.status, JSON.stringify({ at, text }), w.id],
          );
        break;
      }
    }
  }
  return {
    view,
    cards,
    refresh,
    perform,
    registration,
    callback,
    installed: (id: number) => installed(id)?.[0],
    connect,
    readOnly: (id: number, names: string[]) =>
      leftOut.has(id) ||
      protectedRepos.some((repo) =>
        names.some((name) => name.toLowerCase() === repo.toLowerCase()),
      ),
    login: () => app && app.slug + "[bot]",
    webhookSecret: () => process.env.GITHUB_WEBHOOK_SECRET || app?.webhookSecret,
    protect(repos: string[]) {
      const names = [...new Set(repos)];
      if (JSON.stringify(names) !== JSON.stringify(protectedRepos)) {
        protectedRepos = names;
        connected.clear();
        return true;
      }
      return false;
    },
    recent: () =>
      db
        .query<{ id: number; title: string }, []>(
          "SELECT id,title FROM tasks WHERE status!='Done' ORDER BY id DESC LIMIT 5",
        )
        .all(),
  };
}
