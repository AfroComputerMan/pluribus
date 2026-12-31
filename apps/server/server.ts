import { loadDefinition } from "../../packages/definition";
import { detail as githubDetail, readFactory } from "./github-factory";
import { readFileSync, existsSync } from "node:fs";
import { designImages } from "./design";
import { homedir } from "node:os";
import { join } from "node:path";
import { projects, resolveRepo } from "./projects";
import { workItems } from "./work-item-store";
import { githubConnector } from "./github-connector";
import { factoryWrite } from "./factory-write";
import { connectors } from "./connectors";
import { grade } from "./grade";
import { Database } from "bun:sqlite";
import type { ServerWebSocket } from "bun";
import {
  factory,
  request,
  type FactorySummary,
  type Factory,
  type Frame,
  type Run,
} from "../../packages/protocol";
import { randomBytes, createHash } from "node:crypto";
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
type Client = {
  scope: string;
  sidebarSent?: boolean;
  error?: string;
  sent?: string;
  posting?: boolean;
  lastTask?: number;
  registration?: NonNullable<Frame["workspace"]>["registration"];
  hash: string;
  page: string;
  since?: { seq: number; log: string };
};
type Socket = ServerWebSocket<Client>;
export function send(ws: Pick<Socket, "send" | "close">, data: string) {
  if (ws.send(data) <= 0) ws.close(1013, "Reconnect to catch up");
}
type Remote = { id: number; name: string; repo: string };
type Hub = {
  db: Database;
  icons: Record<string, string>;
  list: () => FactorySummary[];
  changed: () => void;
  add: (input: { repo: string; name: string }, hash: string) => Promise<void>;
  origin: () => string;
  valid: (hash: string) => boolean;
  revoke: (hash: string) => void;
  moved: (factory: number, item: number) => void;
};
function factoryScope(
  db: Database,
  hub: Hub,
  detail: ((run: Run) => Promise<Run>) | undefined,
  evaluate: typeof grade,
  remote?: Remote,
) {
  db.run("CREATE TABLE IF NOT EXISTS identity(id TEXT PRIMARY KEY)");
  db.run("CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, page TEXT, data TEXT)");
  db.run("CREATE INDEX IF NOT EXISTS by_page ON events(page,seq)");
  if (!db.query("SELECT id FROM identity").get())
    db.run("INSERT INTO identity VALUES (?)", [crypto.randomUUID()]);
  const { id: log } = db.query<{ id: string }, []>("SELECT id FROM identity").get()!;
  const board = projects(db);
  let integrations: Frame["integrations"];
  db.run("CREATE TABLE IF NOT EXISTS drafts(id TEXT PRIMARY KEY,text TEXT)");
  const clients = new Set<Socket>();
  const items = workItems(db, (item) => {
    for (const c of clients) if (c.data.page.startsWith("board")) sync(c);
    if (remote) hub.moved(remote.id, item.id);
  });
  db.run("CREATE TABLE IF NOT EXISTS grades(id TEXT PRIMARY KEY,data TEXT)");
  const recent = db.query<{ seq: number; data: string }, [string, number]>(
    "SELECT seq,data FROM events WHERE page=? AND seq>? ORDER BY seq LIMIT 101",
  );
  const last = db.query<{ seq: number }, [string]>(
    "SELECT seq FROM events WHERE page=? ORDER BY seq DESC LIMIT 1",
  );
  db.run("CREATE TABLE IF NOT EXISTS views(page TEXT PRIMARY KEY,data TEXT)");
  const current = new Map<string, Factory>(
    db
      .query<{ page: string; data: string }, []>("SELECT * FROM views")
      .all()
      .map((row) => [row.page, factory.parse(JSON.parse(row.data))]),
  );
  let ready = current.has("runs");
  let offline = ready;
  const gradeKey = (r: Run) => r.pr ?? r.thread ?? "run:" + r.id;
  for (const r of current.get("scorers")?.runs ?? [])
    db.run("UPDATE OR IGNORE grades SET id=? WHERE id=?", [gradeKey(r), r.id]);
  let grading: string | undefined;
  let gradeError: { page: string; message: string } | undefined;
  const complete = (r?: Run) => r && !r.events.some((e) => e.stage === "Source");
  const loading = new Set<string>();
  const full = new Map<string, Run>();
  const images = new Map<string, string[]>();
  const rendering = new Set<string>();
  const sessions = process.env.FACTORY_SESSIONS ?? join(homedir(), ".omp/factory-sessions");
  async function gallery(page: string, index?: number) {
    const r = current.get(page)?.runs[0];
    if (remote || !process.env.FACTORY_PATH || r?.type !== "Design") return;
    if (index === undefined && rendering.has(page)) return;
    if (index === undefined) rendering.add(page);
    const files = await designImages(sessions, r.id, index).finally(() => {
      if (index === undefined) rendering.delete(page);
    });
    if (current.get(page)?.runs[0]?.id !== r.id) return;
    if (index !== undefined) return files[0];
    if (JSON.stringify(files) !== JSON.stringify(images.get(page) ?? [])) {
      if (files.some(Boolean)) images.set(page, files);
      else images.delete(page);
      for (const c of clients) if (c.data.page === page || c.data.page.startsWith("board")) sync(c);
    }
  }
  let source: Factory | undefined;
  function notify(page?: string) {
    for (const ws of clients) {
      if (!page) ws.data.sidebarSent = false;
      if (!page || ws.data.page === page) sync(ws);
    }
  }
  async function expand(page: string) {
    const base = current.get(page)?.runs[0];
    if (
      !detail ||
      !base ||
      loading.has(page) ||
      !source ||
      (base.merged && complete(full.get(page)))
    )
      return;
    loading.add(page);
    try {
      const r = await detail(base);
      if (
        current.get(page)?.runs[0]?.updated === r.updated &&
        current.get(page)?.runs[0]?.pr === r.pr &&
        JSON.stringify(full.get(page)?.events) !== JSON.stringify(r.events)
      ) {
        full.set(page, r);
        notify(page);
        if (!r.merged)
          for (const client of clients) if (client.data.page.startsWith("board")) sync(client);
      }
    } catch {
      full.delete(page);
    } finally {
      loading.delete(page);
    }
  }
  function stale() {
    if (!ready)
      publish({ name: remote?.name ?? "Factory", stages: [], edges: [], runs: [] }, false);
    offline = true;
    hub.changed();
    board.protect([]);
    for (const ws of clients) sync(ws);
  }
  async function judge(page: string) {
    const r = full.get(page) ?? current.get(page)?.runs[0];
    if (!r || grading === page) return;
    if (grading) {
      gradeError = { page, message: "Another run is being graded. Try again shortly." };
      notify(page);
      return;
    }
    if (loading.has(page) || (detail && !complete(full.get(page)))) {
      gradeError = { page, message: "Wait for the conversation to load, then retry." };
      notify(page);
      void expand(page);
      return;
    }
    grading = page;
    gradeError = undefined;
    try {
      notify(page);
      const scores = await evaluate(r);
      db.run("INSERT OR REPLACE INTO grades VALUES(?,?)", [gradeKey(r), JSON.stringify(scores)]);
      if (source) publish(source, !offline);
    } catch {
      gradeError = {
        page,
        message: "Could not grade this run. Check subscription and transcript evidence.",
      };
    } finally {
      grading = undefined;
      notify(page);
    }
  }
  let protectedRepos: string[] = [];
  const enabled = () =>
    !remote &&
    process.env.FACTORY_WRITES === "1" &&
    !offline &&
    !!process.env.FACTORY_PATH &&
    !!source?.newIssue &&
    protectedRepos.length > 0;
  async function post(ws: Socket, action: Parameters<typeof factoryWrite>[1]) {
    const { page, hash } = ws.data;
    if (ws.data.posting) return;
    ws.data.posting = true;
    try {
      if (!enabled()) throw Error("Factory writes disabled.");
      const repos = protectedRepos;
      const allowed = () => repos === protectedRepos && enabled() && hub.valid(hash);
      const targets = await Promise.all(repos.map(resolveRepo)).catch(() => []);
      const target = targets.at(-1);
      if (!target || !targets.slice(0, -1).some((r) => r.id === target.id) || !allowed())
        throw Error("Unable to verify the factory repository.");
      const sent = await factoryWrite(target, action, allowed);
      if (ws.data.page === page) ws.data.sent = sent;
    } catch (e) {
      if (ws.data.page === page)
        ws.data.error = e instanceof Error ? e.message : "Factory unavailable.";
    } finally {
      ws.data.posting = false;
      if (clients.has(ws)) sync(ws);
    }
  }
  function draftId(page: string) {
    const r = current.get(page)?.runs[0];
    return page + "/" + (r?.questionId ?? "");
  }
  function sync(ws: Socket, token?: string, pong?: number, preview?: string) {
    const { page, since, hash } = ws.data;
    if (!hub.valid(hash)) return ws.close(4401);

    const view = current.get(page.startsWith("self-improvement/") ? "self-improvement" : page) ?? {
      ...current.get("runs")!,
      runs: [],
    };
    const { runs, ...meta } = view;
    if (offline) meta.warning = "Source offline. Showing the last saved view.";
    const devices =
      page === "settings"
        ? hub.db
            .query<
              { id: number; name: string; expires: number; current: number; seen: number | null },
              [string, number]
            >(
              "SELECT a.rowid id,COALESCE(d.name,'Browser') name,a.expires,d.seen,a.hash=? current FROM access a LEFT JOIN devices d ON d.hash=a.hash WHERE pairing=0 AND expires>?",
            )
            .all(hash, Date.now())
            .map((d) => ({ ...d, current: !!d.current }))
        : undefined;
    const tasks = board.recent();
    const workspace =
      page === "home" || page.startsWith("board") || page === "settings"
        ? board.view(page.startsWith("board"))
        : undefined;
    if (workspace) {
      workspace.lastTask = ws.data.lastTask;
      workspace.registration = workspace.install ? undefined : ws.data.registration;
      workspace.error = ws.data.error || workspace.error;
    }
    const questions = current
      .get("home")
      ?.runs.filter((r) => r.waiting)
      .map(({ id, title }) => ({ id, title }));
    const all = current.get("runs")?.runs ?? [];
    const cards =
      workspace && page.startsWith("board")
        ? board.cards(
            all.map((r) => current.get("run/" + r.id)?.runs[0] ?? r),
            workspace.tasks,
          )
        : undefined;
    for (const card of cards ?? []) {
      card.images = images
        .get("run/" + card.id)
        ?.filter(Boolean)
        .slice(0, 2);
      const message = full
        .get("run/" + card.id)
        ?.events.findLast((e) => e.stage === "Thread" && e.role === "assistant");
      if (message && (!card.note || (message.at ?? "") > (card.noteAt ?? ""))) {
        card.note = message.text.slice(0, 500);
        card.noteAt = message.at;
      }
    }
    const active = all
      .filter((r) => !r.merged && !r.waiting && !r.parked)
      .slice(0, 4)
      .map(({ id, title, stage }) => ({ id, title, stage }));
    const evaluations = current
      .get("self-improvement")
      ?.proposals?.slice(0, 2)
      .map(({ at, title }) => ({ at, title }));
    const draft = page.startsWith("run/")
      ? db
          .query<{ text: string }, [string]>("SELECT text FROM drafts WHERE id=?")
          .get(draftId(page))?.text
      : undefined;
    const expanded = full.get(page);
    const seq = last.get(page)?.seq ?? 0;
    const rows = since?.log === log && since.seq <= seq ? recent.all(page, since.seq) : [];
    const reset =
      since?.log !== log ||
      since.seq > seq ||
      rows.length >= 100 ||
      !!expanded ||
      images.has(page) ||
      (!rows.length && since.seq !== seq);
    const changes = new Map<string, Factory["runs"][number]>();
    const removed = new Set<string>();
    if (!reset)
      for (const row of rows) {
        const d: Frame = JSON.parse(row.data);
        for (const id of d.removed) {
          changes.delete(id);
          removed.add(id);
        }
        for (const run of d.runs) {
          removed.delete(run.id);
          changes.set(run.id, run);
        }
      }
    send(
      ws,
      JSON.stringify({
        v: 1,
        page,
        seq,
        log,
        reset,
        meta,
        token,
        devices,
        factories: page === "home" || !ws.data.sidebarSent ? hub.list() : undefined,
        icons: ws.data.sidebarSent ? undefined : hub.icons,
        factoryWrites: enabled(),
        sent: ws.data.sent,
        workspace,
        workItems: page.startsWith("board") ? items.open() : undefined,
        tasks,
        questions,
        active,
        cards,
        evaluations,
        draft,
        error: ws.data.error,
        integrations: page === "connectors" ? integrations : undefined,
        pong,
        preview,
        grading:
          grading === page
            ? "Grading " + page.slice(4)
            : gradeError?.page === page
              ? gradeError.message
              : undefined,
        runs:
          (expanded || images.has(page)) && runs[0]
            ? [{ ...runs[0], images: images.get(page), events: expanded?.events ?? runs[0].events }]
            : reset
              ? runs
              : [...changes.values()],
        removed: [...removed],
      } satisfies Frame),
    );
    ws.data.sidebarSent = true;
    ws.data.since = { seq, log };
  }
  function refreshCards() {
    for (const r of source?.runs ?? [])
      if (!r.merged && r.type === "Design" && !images.has("run/" + r.id))
        void gallery("run/" + r.id);
    for (const r of (source?.runs ?? [])
      .filter((r) => !r.merged && r.thread && !r.parked && !r.waiting)
      .slice(0, 4))
      void expand("run/" + r.id);
  }
  function publish(input: Factory, live = true) {
    input = factory.parse(input);
    const first = !source;
    source = input;
    const names =
      remote || !live || !input.definition?.repositories.length || input.definition.warning
        ? []
        : [
            ...input.definition.repositories,
            ...(input.newIssue
              ? [new URL(input.newIssue).pathname.split("/").slice(1, 3).join("/")]
              : []),
          ];
    if (JSON.stringify(names) !== JSON.stringify(protectedRepos)) protectedRepos = names;
    const protectionChanged = board.protect(names);
    if (!remote && (first || protectionChanged))
      void board.refresh().then(() => {
        for (const c of clients)
          if (["home", "settings", "board"].includes(c.data.page.split("/")[0])) sync(c);
      });
    void connectors(process.env.CONNECTOR_DIR, input)
      .then((rows) => {
        if (JSON.stringify(rows) !== JSON.stringify(integrations)) {
          integrations = rows;
          notify("connectors");
        }
      })
      .catch(() => {
        integrations = undefined;
        notify("connectors");
      });
    const { runs, definition, proposals, ...meta } = input;
    const scores = new Map(
      db
        .query<{ id: string; data: string }, []>("SELECT * FROM grades")
        .all()
        .map((g) => [g.id, JSON.parse(g.data)]),
    );
    for (const r of runs) r.scores = scores.get(gradeKey(r));
    const views = new Map<string, Factory>();
    const list = runs
      .filter((r) => !r.historyOnly)
      .map(({ id, title, stage, lane, pr, merged, waiting, waitingSince, updated, parked }) => ({
        id,
        title,
        stage,
        lane,
        pr,
        merged,
        waiting,
        waitingSince,
        updated,
        parked,
        events: [],
      }));
    views.set("runs", { ...meta, runs: list });
    views.set("home", { ...meta, runs: list.filter((r) => r.waiting || r.parked) });
    views.set("blueprint", { ...meta, definition, runs: list });
    views.set("metrics", {
      ...meta,
      runs: runs
        .filter((r) => r.merged)
        .map(
          ({
            id,
            title,
            stage,
            merged,
            cost,
            hours,
            handovers,
            issue,
            lane,
            model,
            turns,
            rounds,
            scores,
            historyOnly,
            pr,
          }) => ({
            id,
            title,
            stage,
            merged,
            cost,
            hours,
            handovers,
            issue,
            lane,
            model,
            turns,
            rounds,
            scores,
            historyOnly,
            pr,
            events: [],
          }),
        ),
    });
    for (const page of [
      "workers",
      "automations",
      "scorers",
      "benchmarks",
      "settings",
      "definition",
      "connectors",
    ])
      views.set(page, {
        ...meta,
        definition,
        runs:
          page === "scorers" ? runs.filter((r) => r.scores).map((r) => ({ ...r, events: [] })) : [],
      });
    views.set("self-improvement", { ...meta, proposals, runs: [] });
    for (const r of runs)
      if (!r.historyOnly) {
        if (r.waiting) r.questionId ??= r.waitingSince ?? digest(r.waiting);
        views.set("run/" + r.id, { ...meta, runs: [r] });
      }
    const gone = [...current.keys()].filter((page) => !views.has(page));
    const changed = new Set<string>();
    db.transaction(() => {
      for (const [page, view] of views) {
        const prev = current.get(page);
        const old = new Map(prev?.runs.map((r) => [r.id, JSON.stringify(r)]));
        const updates = view.runs.filter((r) => {
          const before = old.get(r.id);
          old.delete(r.id);
          return before !== JSON.stringify(r);
        });
        if (
          !updates.length &&
          !old.size &&
          prev &&
          JSON.stringify({ ...prev, runs: [] }) === JSON.stringify({ ...view, runs: [] })
        )
          continue;
        db.run("INSERT INTO events(page,data) VALUES(?,?)", [
          page,
          JSON.stringify({ runs: updates, removed: [...old.keys()] }),
        ]);
        db.run("INSERT OR REPLACE INTO views VALUES(?,?)", [page, JSON.stringify(view)]);
        db.run(
          "DELETE FROM events WHERE page=? AND seq <= (SELECT seq FROM events WHERE page=? ORDER BY seq DESC LIMIT 1 OFFSET 100)",
          [page, page],
        );
        if (
          prev?.runs[0]?.updated !== view.runs[0]?.updated ||
          prev?.runs[0]?.pr !== view.runs[0]?.pr ||
          !view.runs.length
        )
          full.delete(page);
        if (prev?.runs[0]?.updated !== view.runs[0]?.updated) images.delete(page);
        changed.add(page);
      }
      for (const page of gone) {
        db.run("DELETE FROM views WHERE page=?", [page]);
        db.run("DELETE FROM events WHERE page=?", [page]);
      }
    })();
    for (const page of gone) {
      current.delete(page);
      full.delete(page);
      images.delete(page);
      changed.add(page);
    }
    for (const [page, view] of views) current.set(page, view);

    ready = true;
    if ([...clients].some((c) => c.data.page.startsWith("board"))) refreshCards();
    const recovering = live && offline;
    if (live) offline = false;
    if (remote && (recovering || changed.has("runs") || changed.has("metrics"))) hub.changed();
    for (const ws of clients) {
      if (
        recovering ||
        changed.has(ws.data.page) ||
        (ws.data.page.startsWith("board") && [...changed].some((p) => p.startsWith("run/"))) ||
        changed.has("home") ||
        changed.has("runs") ||
        changed.has("self-improvement")
      )
        sync(ws);
      if (ws.data.page.startsWith("run/") && grading !== ws.data.page) void expand(ws.data.page);
    }
  }
  function receive(ws: Socket, a: ReturnType<typeof request.parse>, token?: string) {
    const { page, hash } = ws.data;
    clients.add(ws);

    if (!a.heartbeat) ws.data.sent = undefined;
    if (!token && a.onboard && page === "home" && !remote) {
      void hub.add(a.onboard, hash).catch(() => {
        ws.data.error =
          "Could not add factory. Check GitHub access and whether this repository is already connected.";
        if (clients.has(ws)) sync(ws);
      });
      return;
    }
    if (!token && a.factoryTask) {
      if (page !== "board" || !enabled()) {
        ws.data.error = "Factory writes disabled.";
        sync(ws);
        return;
      }
      void post(ws, { kind: "issue", ...a.factoryTask });
      return;
    }
    if (!token && a.image !== undefined && page.startsWith("run/")) {
      void gallery(page, a.image).then((image) => {
        if (ws.data.page === page && clients.has(ws)) {
          if (!image) ws.data.error = "Image unavailable";
          sync(ws, undefined, undefined, image);
        }
      });
      return;
    }
    if (!token && a.heartbeat) {
      send(ws, JSON.stringify({ heartbeat: true }));
      return;
    }
    if (!token && a.work) {
      if (
        ("run" in a.work && a.work.run && !current.get("run/" + a.work.run)?.runs.length) ||
        (!source && a.work.kind !== "update")
      ) {
        ws.data.error = "Wait for the factory to load.";
        sync(ws);
        return;
      }
      if (a.work.kind === "register") {
        if (remote) {
          ws.data.error = "Use global settings to register GitHub.";
          return sync(ws);
        }
        try {
          ws.data.registration = board.registration(hub.origin(), () => hub.valid(hash));
        } catch {
          ws.data.error = "GitHub App already registered.";
        }
        sync(ws);
      } else {
        void board
          .perform(
            a.work,
            a.work.kind === "move" ? current.get("run/" + a.work.run)?.runs[0] : undefined,
          )
          .then((id) => {
            if (id) ws.data.lastTask = id;
            for (const c of clients)
              if (c === ws || c.data.page.startsWith("board") || a.work?.kind !== "move") sync(c);
          })
          .catch((e) => {
            ws.data.error =
              e.message === "Status changed"
                ? "Status changed on another device. Review the move and try again."
                : "Could not save. Check the name and repository access.";
            sync(ws);
          });
      }
      return;
    }
    if (!token && a.draft) {
      const r = current.get(page)?.runs[0];
      if (
        page !== "run/" + a.draft.id ||
        !r?.waiting ||
        !r.questionId ||
        r.questionId !== a.draft.questionId
      ) {
        ws.data.error = "The question changed. Your text was not saved.";
        sync(ws);
        return;
      }
      db.run("INSERT OR REPLACE INTO drafts VALUES(?,?)", [draftId(page), a.draft.text]);
      if (a.draft.send) {
        const gate = r.events.findLast((e) => e.gate && e.at === r.waitingSince);
        if (!enabled() || !gate) {
          ws.data.error = "Factory sending disabled or question unavailable.";
          sync(ws);
          return;
        }
        void post(ws, {
          kind: "answer",
          issue: Number(r.id),
          questionId: r.questionId,
          question: gate.text,
          answer: a.draft.text,
        });
      } else notify(page);
      return;
    }
    if (!token && page === "connectors" && (a.add || a.check || a.remove) && source) {
      void connectors(process.env.CONNECTOR_DIR, source, a)
        .then((rows) => {
          integrations = rows;
          notify(page);
        })
        .catch(() => {
          ws.data.error =
            "Connector unavailable. Use a unique name and a public HTTPS endpoint without credentials.";
          sync(ws);
        });
      return;
    }
    if (a.revoke && page === "settings") {
      const target = hub.db
        .query<{ hash: string }, [number]>("SELECT hash FROM access WHERE rowid=? AND pairing=0")
        .get(a.revoke);
      if (target) hub.revoke(target.hash);
      return;
    }
    sync(ws, token, a.ping);
    if (page.startsWith("board")) refreshCards();
    if (page.startsWith("run/")) {
      if (!a.ping) void gallery(page);
      if (a.grade === page.slice(4)) void judge(page);
      else if (!a.ping) void expand(page);
    }
  }
  function summary(): FactorySummary {
    const runs = current.get("runs");
    const repo =
      remote?.repo ??
      (runs?.newIssue
        ? new URL(runs.newIssue).pathname.split("/").slice(1, 3).join("/")
        : current.get("definition")?.definition?.repositories[0]);
    const open = runs?.runs.filter((r) => !r.merged && !r.parked && !r.waiting) ?? [];
    const queued = open.filter((r) => r.stage === "Queued").length;
    return {
      id: remote ? String(remote.id) : "main",
      name: remote?.name ?? runs?.name ?? "Factory",
      repo,
      sample: !remote && !process.env.FACTORY_PATH,
      updated: runs?.updated,
      warning: offline ? "Offline" : runs?.warning,
      active: open.length - queued,
      queued,
      waiting: runs?.runs.filter((r) => r.waiting).length ?? 0,
      merged:
        current
          .get("metrics")
          ?.runs.filter((r) => r.merged && Date.parse(r.merged) >= Date.now() - 30 * 86400000)
          .length ?? 0,
    };
  }
  return {
    publish,
    stale,
    summary,
    clients,
    notify,
    receive,
    board,
    workItems: items,
    ready: () => ready,
  };
}
export function start(
  db: Database,
  port: number,
  web?: (req: Request) => Response,
  origin?: string,
  detail?: (run: Run) => Promise<Run>,
  evaluate = grade,
) {
  db.run(
    "CREATE TABLE IF NOT EXISTS access(hash TEXT PRIMARY KEY, expires INTEGER, pairing INTEGER)",
  );
  function grant(pairing: number, ttl: number) {
    db.run("DELETE FROM access WHERE expires<=?", [Date.now()]);
    const token = randomBytes(pairing ? 12 : 32).toString("base64url");
    db.run("INSERT INTO access VALUES(?,?,?)", [digest(token), Date.now() + ttl, pairing]);
    return token;
  }
  db.run("CREATE TABLE IF NOT EXISTS devices(hash TEXT PRIMARY KEY,name TEXT)");
  if (!db.query("SELECT 1 FROM pragma_table_info('devices') WHERE name='seen'").get())
    db.run("ALTER TABLE devices ADD COLUMN seen INTEGER");
  function revoke(hash: string | null) {
    db.run("DELETE FROM access WHERE ? IS NULL OR hash=?", [hash, hash]);
    db.run("DELETE FROM devices WHERE hash NOT IN (SELECT hash FROM access)");
    for (const scope of scopes.values())
      for (const ws of scope.clients) if (!hash || ws.data.hash === hash) ws.close(4401);
    for (const scope of scopes.values()) scope.notify("settings");
  }
  const valid = db.query<{ pairing: number }, [string, number]>(
    "SELECT pairing FROM access WHERE hash=? AND expires>?",
  );

  const scopes = new Map<string, ReturnType<typeof factoryScope>>();
  const refreshers = new Set<() => Promise<void>>();
  db.run(
    "CREATE TABLE IF NOT EXISTS factories(id INTEGER PRIMARY KEY, name TEXT, repo TEXT UNIQUE COLLATE NOCASE)",
  );
  const config = join(homedir(), ".local/share/pluribus/config");
  const iconPath = join(config, "icons.json");
  const icons: Record<string, string> = {};
  if (existsSync(iconPath)) {
    try {
      for (const [key, value] of Object.entries(JSON.parse(readFileSync(iconPath, "utf8"))))
        if (
          typeof value === "string" &&
          /^data:image\/(png|webp);base64,[a-z0-9+/=]{1,32768}$/i.test(value)
        )
          icons[key.toLowerCase()] = value;
    } catch {
      console.warn("Unable to load project icons. Check icons.json.");
    }
  }
  const hub: Hub = {
    db,
    icons,
    revoke,
    valid: (hash) => !!valid.get(hash, Date.now()),
    moved: (factory, item) => void connector?.moved(factory, item),
    list: () => Array.from(scopes.values(), (scope) => scope.summary()),
    changed: () => scopes.get("main")?.notify("home"),
    origin: () => process.env.PUBLIC_SERVER_URL || (web && origin) || server.url.origin,
    async add({ repo, name }, hash) {
      const target = await resolveRepo(repo);
      const primary = main.summary().repo;
      if (
        primary &&
        (primary.toLowerCase() === target.repo.toLowerCase() ||
          (process.env.FACTORY_PATH && (await resolveRepo(primary)).id === target.id))
      )
        throw Error();
      if (!hub.valid(hash) || repo.toLowerCase() !== target.repo.toLowerCase()) throw Error();
      db.run("INSERT INTO factories(id,name,repo) VALUES (?,?,?)", [target.id, name, target.repo]);
      attach({ ...target, name });
      for (const scope of scopes.values()) scope.notify();
    },
  };
  const main = factoryScope(db, hub, detail, evaluate);
  scopes.set("main", main);
  const connector = process.env.GITHUB_WEBHOOK_URL ? githubConnector(db, main.board) : undefined;
  function attach(remote: Remote) {
    const file =
      db.filename && db.filename !== ":memory:" ? db.filename + "." + remote.id : ":memory:";
    const local = new Database(file, { create: true });
    const scope = factoryScope(
      local,
      hub,
      (r) => githubDetail(remote.repo, local, r),
      evaluate,
      remote,
    );
    scopes.set(String(remote.id), scope);
    connector?.attach({ id: remote.id, repo: remote.repo, db: local, items: scope.workItems });
    let busy = false;
    async function refresh() {
      if (busy) return;
      busy = true;
      try {
        const data = await readFactory(remote, local);
        const definition = join(config, String(remote.id));
        if (existsSync(definition)) data.definition = loadDefinition(definition, local);
        scope.publish({ ...data, name: remote.name });
      } catch {
        scope.stale();
      } finally {
        busy = false;
      }
    }
    refreshers.add(refresh);
    void refresh();
  }
  for (const remote of db.query<Remote, []>("SELECT * FROM factories ORDER BY name").all())
    attach(remote);
  const server = Bun.serve<Client>({
    hostname: "127.0.0.1",
    port,
    fetch(req, s) {
      const url = new URL(req.url);
      if (url.pathname === "/github/callback") return main.board.callback(url);
      if (url.pathname === "/webhooks/github")
        return connector?.receive(req) ?? new Response(null, { status: 404 });
      if (url.pathname !== "/socket") return web?.(req) ?? new Response(null, { status: 404 });
      const from = req.headers.get("origin");
      if (
        from !== s.url.origin &&
        from !== `http://localhost:${s.port}` &&
        (!origin || from !== origin)
      )
        return new Response(null, { status: 403 });
      const scope = url.searchParams.get("factory") ?? "main";
      if (s.upgrade(req, { data: { scope, page: "", hash: "" } })) return;
      return new Response(null, { status: 400 });
    },
    websocket: {
      maxPayloadLength: 32768,
      backpressureLimit: 1024 * 1024,
      closeOnBackpressureLimit: true,
      message(ws, data) {
        let raw: unknown;
        try {
          raw = JSON.parse(String(data));
        } catch {
          return ws.close(4400);
        }
        const parsed = request.safeParse(raw);
        if (!parsed.success) return ws.close(4400);
        const { page, key, since } = parsed.data;
        const hash = digest(key);
        const auth = valid.get(hash, Date.now());
        if (!auth) return ws.close(4401);
        const scope = scopes.get(ws.data.scope);
        if (!scope) return ws.close(4404);
        if (!scope.ready()) return ws.close(1013);
        let token;
        if (auth.pairing) {
          db.run("DELETE FROM access WHERE hash=?", [hash]);
          token = grant(0, 90 * 86400000);
        }
        ws.data = { ...ws.data, hash: token ? digest(token) : hash, page, since, error: undefined };
        db.run(
          "INSERT INTO devices(hash,name,seen) VALUES(?,?,?) ON CONFLICT(hash) DO UPDATE SET name=excluded.name,seen=excluded.seen WHERE seen IS NULL OR seen < excluded.seen-30000",
          [ws.data.hash, parsed.data.device || "Browser", Date.now()],
        );
        if (token) scope.notify("settings");
        scope.receive(ws, parsed.data, token);
      },
      close(ws) {
        scopes.get(ws.data.scope)?.clients.delete(ws);
      },
    },
  });
  return {
    server,
    publish: main.publish,
    workItems: main.workItems,
    stale: main.stale,
    refreshFactories: () => {
      for (const refresh of refreshers) void refresh();
      void connector?.tick();
    },
    pair: (ttl = 300000) => grant(1, ttl),
    revoke(token?: string) {
      revoke(token ? digest(token) : null);
    },
  };
}
