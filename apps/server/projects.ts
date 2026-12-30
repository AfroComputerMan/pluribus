import type { Database } from "bun:sqlite";
import { createAppAuth } from "@octokit/auth-app";
import type { Action, Workspace, Frame, Run } from "../../packages/protocol";

type Task = Workspace["tasks"][number];
type Project = Workspace["projects"][number];
type Credentials = { appId: number; privateKey: string; slug: string };
async function github(path: string, token?: string, body?: object) {
  const response = await fetch("https://api.github.com" + path, {
    headers: {
      Accept: "application/vnd.github+json",
      ...(token ? { Authorization: "Bearer " + token } : {}),
      "Content-Type": "application/json",
    },
    method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw Error("GitHub request failed");
  return await response.json();
}
export function projects(db: Database) {
  db.run(
    "CREATE TABLE IF NOT EXISTS projects(id INTEGER PRIMARY KEY,name TEXT UNIQUE COLLATE NOCASE,repo TEXT,github INTEGER DEFAULT 0)",
  );
  db.run(
    "CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY,project INTEGER,title TEXT,description TEXT,status TEXT,issue TEXT,updates TEXT)",
  );
  if (!db.query("SELECT 1 FROM pragma_table_info('tasks') WHERE name='type'").get())
    db.run("ALTER TABLE tasks ADD COLUMN type TEXT");
  db.run("CREATE TABLE IF NOT EXISTS positions(run TEXT PRIMARY KEY,status TEXT)");
  db.run("CREATE TABLE IF NOT EXISTS links(task INTEGER PRIMARY KEY,run TEXT)");
  db.run("CREATE TABLE IF NOT EXISTS github_app(id INTEGER PRIMARY KEY,settings TEXT)");
  const stored = db
    .query<{ settings: string }, []>("SELECT settings FROM github_app WHERE id=1")
    .get();
  let app: Credentials | undefined = stored && JSON.parse(stored.settings);
  let pending: { state: string; expires: number } | undefined;
  let repositories: string[] = [];
  let connected = new Map<string, number>();
  let protectedRepos: string[] = [];
  let loading = false,
    warning: string | undefined;
  const list = () =>
    db
      .query<Project, []>("SELECT * FROM projects ORDER BY id")
      .all()
      .map((p) => ({ ...p, github: !!p.github }));
  const permitted = (repo: string) =>
    connected.has(repo) && !protectedRepos.some((r) => r.toLowerCase() === repo.toLowerCase());
  const tasks = () =>
    db
      .query<Omit<Task, "updates"> & { updates: string }, []>(
        "SELECT tasks.*,links.run FROM tasks LEFT JOIN links ON task=id ORDER BY id DESC",
      )
      .all()
      .map((t) => ({
        ...t,
        run: t.run || undefined,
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
    if (loading) return;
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
        const next = new Map<string, number>();
        for (let page = 1; ; page++) {
          const installs = await github("/app/installations?per_page=100&page=" + page, jwt.token);
          for (const installation of installs) {
            if (installation.suspended_at || installation.permissions?.issues !== "write") continue;
            const token = await auth({ type: "installation", installationId: installation.id });
            for (let i = 1; ; i++) {
              const { repositories } = await github(
                "/installation/repositories?per_page=100&page=" + i,
                token.token,
              );
              for (const r of repositories)
                if (r.has_issues && !r.archived) next.set(r.full_name, installation.id);
              if (repositories.length < 100) break;
            }
          }
          if (installs.length < 100) break;
        }
        connected = next;
      }
    } catch {
      warning = "Unable to refresh GitHub repositories.";
    } finally {
      loading = false;
    }
  }
  function registration(origin: string) {
    if (app) throw Error("App already registered");
    origin = new URL(origin).origin;
    const state = crypto.randomUUID();
    pending = { state, expires: Date.now() + 600000 };
    return {
      state,
      manifest: JSON.stringify({
        name: "Pluribus-" + state.slice(0, 8),
        url: origin,
        redirect_url: origin + "/github/callback",
        public: false,
        hook_attributes: { active: false },
        default_permissions: { issues: "write" },
        default_events: [],
      }),
    };
  }
  async function callback(url: URL) {
    const code = url.searchParams.get("code");
    if (
      app ||
      !pending ||
      pending.expires < Date.now() ||
      pending.state !== url.searchParams.get("state") ||
      !code
    )
      return new Response("Expired GitHub setup", { status: 400 });
    pending = undefined;
    try {
      const data = await github(
        "/app-manifests/" + encodeURIComponent(code) + "/conversions",
        undefined,
        {},
      );
      if (!data.id || !data.pem || !data.slug) throw Error();
      const credentials = { appId: data.id, privateKey: data.pem, slug: data.slug };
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
  async function perform(w: NonNullable<Action["work"]>) {
    const at = new Date().toISOString();
    switch (w.kind) {
      case "move":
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
        if (w.repo && !view(false).repos.includes(w.repo)) throw Error("Unknown repository");
        db.run("INSERT INTO projects(name,repo) VALUES (?,?)", [w.name, w.repo]);
        break;
      case "mode": {
        const p = list().find((p) => p.id === w.project);
        if (!p || (w.github && !permitted(p.repo))) throw Error("Install required");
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
            if (!app || !permitted(p.repo)) throw Error();
            const auth = createAppAuth(app);
            const { token } = await auth({
              type: "installation",
              installationId: connected.get(p.repo)!,
              repositoryNames: [p.repo.split("/")[1]],
              permissions: { issues: "write" },
            });
            if (!permitted(p.repo) || !list().some((row) => row.id === p.id && row.github))
              throw Error();
            const result = await github("/repos/" + p.repo + "/issues", token, {
              title: w.title,
              body: w.description,
            });
            if (!result.html_url?.startsWith("https://github.com/" + p.repo + "/issues/"))
              throw Error();
            db.run("UPDATE tasks SET issue=? WHERE id=?", [result.html_url, id]);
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
        if (!old) throw Error();
        const text = [w.status !== old.status ? "Moved to " + w.status : "", w.text.trim()]
          .filter(Boolean)
          .join(" · ");
        if (text)
          db.run(
            "UPDATE tasks SET status=?,updates=json_insert(updates,'$[#]',json(?)) WHERE id=?",
            [w.status, JSON.stringify({ at, text }), w.id],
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
    protect(repos: string[]) {
      protectedRepos = repos;
    },
    recent: () =>
      db
        .query<{ id: number; title: string }, []>(
          "SELECT id,title FROM tasks WHERE status!='Done' ORDER BY id DESC LIMIT 5",
        )
        .all(),
  };
}
