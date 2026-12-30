import { Database } from "bun:sqlite";
import type { ServerWebSocket } from "bun";
import { factory, request, type Factory, type Frame } from "../../packages/protocol";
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
    const token = randomBytes(pairing ? 12 : 32).toString("base64url");
    db.run("INSERT INTO access VALUES(?,?,?)", [digest(token), Date.now() + ttl, pairing]);
    return token;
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
  let ready = false;
  function sync(ws: Socket, token?: string) {
    const { page, since, hash } = ws.data;
    if (!valid.get(hash, Date.now())) return ws.close(4401);

    const view = current.get(page) ?? { ...current.get("runs")!, runs: [] };
    const { runs, ...meta } = view;
    const seq = last.get(page)?.seq ?? 0;
    const rows = since?.log === log && since.seq <= seq ? recent.all(page, since.seq) : [];
    const reset =
      since?.log !== log ||
      since.seq > seq ||
      rows.length > 100 ||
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
        runs: reset ? runs : [...changes.values()],
        removed: [...removed],
      } satisfies Frame),
    );
    ws.data.since = { seq, log };
  }
  function publish(input: Factory) {
    const { runs, ...meta } = factory.parse(input);
    const views = new Map<string, Factory>();
    const list = runs.map(({ id, title, stage, lane, pr, merged, waiting }) => ({
      id,
      title,
      stage,
      lane,
      pr,
      merged,
      waiting,
      events: [],
    }));
    views.set("runs", { ...meta, runs: list });
    views.set("home", { ...meta, runs: list.filter((r) => r.waiting) });
    views.set("blueprint", {
      ...meta,
      runs: runs.map(({ id, stage }) => ({ id, stage, title: "", events: [] })),
    });
    views.set("metrics", {
      ...meta,
      runs: runs
        .filter((r) => r.merged)
        .map(({ id, title, stage, merged, cost, hours, handovers }) => ({
          id,
          title,
          stage,
          merged,
          cost,
          hours,
          handovers,
          events: [],
        })),
    });
    for (const r of runs) views.set("run/" + r.id, { ...meta, runs: [r] });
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
        changed.add(page);
      }
    })();
    for (const [page, view] of views) current.set(page, view);

    ready = true;
    for (const ws of clients) if (changed.has(ws.data.page)) sync(ws);
  }
  const server = Bun.serve<Client>({
    hostname: "127.0.0.1",
    port,
    fetch(req, s) {
      const url = new URL(req.url);
      if (url.pathname !== "/socket") return web?.(req) ?? new Response(null, { status: 404 });
      const from = req.headers.get("origin");
      if (from !== s.url.origin && (!origin || from !== origin))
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
        }
        ws.data = { hash: token ? digest(token) : hash, page, since };
        clients.add(ws);
        sync(ws, token);
      },
      close(ws) {
        clients.delete(ws);
      },
    },
  });
  return {
    server,
    publish,
    pair: (ttl = 300000) => grant(1, ttl),
    revoke(token?: string) {
      const hash = token ? digest(token) : null;
      db.run("DELETE FROM access WHERE ? IS NULL OR hash=?", [hash, hash]);
      for (const ws of clients) if (!hash || ws.data.hash === hash) ws.close(4401);
    },
  };
}
