import { grade } from "./grade";
import { Database } from "bun:sqlite";
import type { ServerWebSocket } from "bun";
import { factory, request, type Factory, type Frame, type Run } from "../../packages/protocol";
import { randomBytes, createHash } from "node:crypto";
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
type Client = {
  hash: string;
  page: string;
  since?: { seq: number; log: string };
};
type Socket = ServerWebSocket<Client>;
export function send(ws: Pick<Socket, "send" | "close">, data: string) {
  if (ws.send(data) <= 0) ws.close(1013, "Reconnect to catch up");
}
export function start(
  db: Database,
  port: number,
  web?: (req: Request) => Response,
  origin?: string,
  detail?: (run: Run) => Promise<Run>,
) {
  db.run("CREATE TABLE IF NOT EXISTS identity(id TEXT PRIMARY KEY)");
  db.run(
    "CREATE TABLE IF NOT EXISTS access(hash TEXT PRIMARY KEY, expires INTEGER, pairing INTEGER)",
  );
  db.run("CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, page TEXT, data TEXT)");
  db.run("CREATE INDEX IF NOT EXISTS by_page ON events(page,seq)");
  if (!db.query("SELECT id FROM identity").get())
    db.run("INSERT INTO identity VALUES (?)", [crypto.randomUUID()]);
  const { id: log } = db.query<{ id: string }, []>("SELECT id FROM identity").get()!;
  const clients = new Set<Socket>();
  function grant(pairing: number, ttl: number) {
    db.run("DELETE FROM access WHERE expires<=?", [Date.now()]);
    const token = randomBytes(pairing ? 12 : 32).toString("base64url");
    db.run("INSERT INTO access VALUES(?,?,?)", [digest(token), Date.now() + ttl, pairing]);
    return token;
  }
  db.run("CREATE TABLE IF NOT EXISTS devices(hash TEXT PRIMARY KEY,name TEXT)");
  db.run("CREATE TABLE IF NOT EXISTS grades(id TEXT PRIMARY KEY,data TEXT)");
  function revoke(hash: string | null) {
    db.run("DELETE FROM access WHERE ? IS NULL OR hash=?", [hash, hash]);
    db.run("DELETE FROM devices WHERE hash NOT IN (SELECT hash FROM access)");
    for (const ws of clients) if (!hash || ws.data.hash === hash) ws.close(4401);
    notify("settings");
  }
  const valid = db.query<{ pairing: number }, [string, number]>(
    "SELECT pairing FROM access WHERE hash=? AND expires>?",
  );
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
  let grading: string | undefined;
  const loading = new Set<string>();
  const full = new Map<string, Run>();
  let source: Factory | undefined;
  function notify(page: string) {
    for (const ws of clients) if (ws.data.page === page) sync(ws);
  }
  async function expand(page: string) {
    const base = current.get(page)?.runs[0];
    if (!detail || !base || loading.has(page) || !source || (base.merged && full.has(page))) return;
    loading.add(page);
    try {
      const r = await detail(base);
      if (
        current.get(page)?.runs[0]?.updated === r.updated &&
        JSON.stringify(full.get(page)?.events) !== JSON.stringify(r.events)
      ) {
        full.set(page, r);
        notify(page);
      }
    } catch {
      full.delete(page);
    } finally {
      loading.delete(page);
    }
  }
  function stale() {
    offline = true;
    for (const ws of clients) sync(ws);
  }
  async function judge(page: string) {
    const r = full.get(page) ?? current.get(page)?.runs[0];
    if (!r || grading?.startsWith("Grading")) return;
    if (loading.has(page) || (detail && !full.has(page))) {
      grading = "Wait for the conversation to load, then retry.";
      notify(page);
      return;
    }
    grading = "Grading " + r.id;
    notify(page);
    try {
      const scores = await grade(r);
      db.run("INSERT OR REPLACE INTO grades VALUES(?,?)", [r.id, JSON.stringify(scores)]);
      grading = undefined;
      if (source) publish(source);
    } catch {
      grading = "Grading unavailable. Check subscription and transcript evidence.";
    }
    notify(page);
  }
  function sync(ws: Socket, token?: string, pong?: number) {
    const { page, since, hash } = ws.data;
    if (!valid.get(hash, Date.now())) return ws.close(4401);

    const view = current.get(page) ?? { ...current.get("runs")!, runs: [] };
    const { runs, ...meta } = view;
    if (offline) meta.warning = "Source offline. Showing the last saved view.";
    const devices =
      page === "settings"
        ? db
            .query<
              { id: number; name: string; expires: number; current: number },
              [string, number]
            >(
              "SELECT a.rowid id,COALESCE(d.name,'Browser') name,a.expires,a.hash=? current FROM access a LEFT JOIN devices d ON d.hash=a.hash WHERE pairing=0 AND expires>?",
            )
            .all(hash, Date.now())
            .map((d) => ({ ...d, current: !!d.current }))
        : undefined;
    const expanded = full.get(page);
    const seq = last.get(page)?.seq ?? 0;
    const rows = since?.log === log && since.seq <= seq ? recent.all(page, since.seq) : [];
    const reset =
      since?.log !== log ||
      since.seq > seq ||
      rows.length >= 100 ||
      !!expanded ||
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
        pong,
        grading: page.startsWith("run/") ? grading : undefined,
        runs:
          expanded && runs[0]
            ? [{ ...runs[0], events: expanded.events }]
            : reset
              ? runs
              : [...changes.values()],
        removed: [...removed],
      } satisfies Frame),
    );
    ws.data.since = { seq, log };
  }
  function publish(input: Factory) {
    source = input;
    const { runs, definition, proposals, ...meta } = factory.parse(input);
    const scores = new Map(
      db
        .query<{ id: string; data: string }, []>("SELECT * FROM grades")
        .all()
        .map((g) => [g.id, JSON.parse(g.data)]),
    );
    for (const r of runs) r.scores = scores.get(r.id);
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
    for (const r of runs) if (!r.historyOnly) views.set("run/" + r.id, { ...meta, runs: [r] });
    for (const page of current.keys()) if (!views.has(page)) views.set(page, { ...meta, runs: [] });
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
        if (prev?.runs[0]?.updated !== view.runs[0]?.updated || !view.runs.length)
          full.delete(page);
        changed.add(page);
      }
    })();
    for (const [page, view] of views) current.set(page, view);

    ready = true;
    const recovering = offline;
    offline = false;
    for (const ws of clients) {
      if (recovering || changed.has(ws.data.page)) sync(ws);
      if (ws.data.page.startsWith("run/") && !grading?.startsWith("Grading"))
        void expand(ws.data.page);
    }
  }
  const server = Bun.serve<Client>({
    hostname: "127.0.0.1",
    port,
    fetch(req, s) {
      const url = new URL(req.url);
      if (url.pathname !== "/socket") return web?.(req) ?? new Response(null, { status: 404 });
      const from = req.headers.get("origin");
      if (
        from !== s.url.origin &&
        from !== `http://localhost:${s.port}` &&
        (!origin || from !== origin)
      )
        return new Response(null, { status: 403 });
      if (s.upgrade(req, { data: { page: "", hash: "" } })) return;
      return new Response(null, { status: 400 });
    },
    websocket: {
      maxPayloadLength: 2048,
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
        if (!ready) return ws.close(1013);
        const hash = digest(key);
        const auth = valid.get(hash, Date.now());
        if (!auth) return ws.close(4401);
        let token;
        if (auth.pairing) {
          db.run("DELETE FROM access WHERE hash=?", [hash]);
          token = grant(0, 90 * 86400000);
          db.run("INSERT INTO devices VALUES(?,?)", [
            digest(token),
            parsed.data.device || "Browser",
          ]);
          notify("settings");
        }
        ws.data = { hash: token ? digest(token) : hash, page, since };
        clients.add(ws);
        if (parsed.data.revoke && page === "settings") {
          const target = db
            .query<{ hash: string }, [number]>(
              "SELECT hash FROM access WHERE rowid=? AND pairing=0",
            )
            .get(parsed.data.revoke);
          if (target) revoke(target.hash);
          return;
        }
        sync(ws, token, parsed.data.ping);
        if (page.startsWith("run/")) {
          if (parsed.data.grade === page.slice(4)) void judge(page);
          else if (!parsed.data.ping) void expand(page);
        }
      },
      close(ws) {
        clients.delete(ws);
      },
    },
  });
  return {
    server,
    publish,
    stale,
    pair: (ttl = 300000) => grant(1, ttl),
    revoke(token?: string) {
      revoke(token ? digest(token) : null);
    },
  };
}
