import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { start, send } from "./server";
import { frame, apply, type Frame } from "../../packages/protocol";
import { sample } from "./sample";
test("pair once, replay changes and removals across a drop, replace a foreign cursor", async () => {
  const db = new Database(":memory:");
  let app = start(db, 0);
  expect(app.server.hostname).toBe("127.0.0.1");
  try {
    let url = app.server.url.origin;
    const read = (key: string, since?: { log: string; seq: number }, origin = url) =>
      new Promise<Frame>((resolve, reject) => {
        const ws: WebSocket = Reflect.construct(WebSocket, [
          url.replace("http", "ws") + "/socket",
          { headers: { Origin: origin } },
        ]);
        ws.onopen = () => ws.send(JSON.stringify({ key, v: 1, page: "runs", since }));
        ws.onmessage = (e) => {
          resolve(frame.parse(JSON.parse(String(e.data))));
          ws.close();
        };
        ws.onclose = (e) => reject(Error(String(e.code)));
        ws.onerror = () => reject(Error("upgrade refused"));
      });
    app.publish(sample(0));
    expect(
      (await read(app.pair(), undefined, "http://localhost:" + app.server.port)).runs.length,
    ).toBeGreaterThan(0);
    await expect(read("bad", undefined, "https://example.org")).rejects.toThrow();
    await expect(read("")).rejects.toThrow("4401");
    const code = app.pair();
    const first = await read(code);
    await expect(read(code)).rejects.toThrow("4401");
    const { seq, log } = first;
    const token = first.token!;
    app.publish(sample(1));
    const latest = sample(2);
    latest.runs.pop();
    latest.runs[0].title = "Updated title";
    app.publish(latest);
    for (const table of ["views", "events"])
      expect(db.query("SELECT 1 FROM " + table + " WHERE page='run/9'").get()).toBeNull();
    const delta = await read(token, { seq, log });
    expect(delta.reset).toBe(false);
    expect(delta.removed).toEqual(["9"]);
    expect(apply(first, delta).runs.map((r) => [r.id, r.title, r.stage])).toEqual(
      latest.runs.map((r) => [r.id, r.title, r.stage]),
    );
    expect((await read(token, { seq: delta.seq, log })).runs).toEqual([]);
    const newest = (page: string) =>
      db
        .query<{ n: number }, [string]>("SELECT MAX(seq) n FROM events WHERE page GLOB ?")
        .get(page)!.n;
    const before = newest("*");
    app.publish({ ...latest, runs: latest.runs.slice(0, 1) });
    expect(newest("runs")).toBeGreaterThan(before);
    app.publish(latest);
    expect((await read(token, { seq, log: "other" })).reset).toBe(true);
    for (let i = 0; i < 102; i++) app.publish(sample(i));
    expect(db.query("SELECT COUNT(*) n FROM events WHERE page='runs'").get()).toEqual({ n: 100 });
    expect((await read(token, { seq, log })).reset).toBe(true);
    const second = await read(app.pair());
    db.run(
      "UPDATE access SET expires=0 WHERE hash=(SELECT hash FROM access ORDER BY rowid DESC LIMIT 1)",
    );
    await expect(read(second.token!)).rejects.toThrow("4401");
    const other = await read(app.pair());
    await app.server.stop(true);
    app = start(db, 0);
    url = app.server.url.origin;
    const offline = await read(token);
    expect(offline.meta.warning).toContain("offline");
    expect(offline.runs.length).toBe(9);
    app.revoke(token);
    expect((await read(other.token!)).log).toBe(log);
    await expect(read(token)).rejects.toThrow("4401");
    await expect(read(app.pair(-1))).rejects.toThrow("4401");
  } finally {
    app.server.stop(true);
  }
});
test("drop a slow socket at the first queued batch", () => {
  let code: number | undefined = 0;
  send(
    {
      send: () => -1,
      close: (c) => {
        code = c;
      },
    },
    "batch",
  );
  expect(code).toBe(1013);
});

test("a revoked registration, stale draft and disabled factory actions cannot write", async () => {
  const db = new Database();
  const app = start(db, 0);
  try {
    const data = sample(0);
    data.runs[0].questionId = "initial";
    app.publish(data);
    const url = app.server.url.origin;
    const ws: WebSocket = Reflect.construct(WebSocket, [
      url.replace("http", "ws") + "/socket",
      { headers: { Origin: url } },
    ]);
    await new Promise<void>((resolve) => (ws.onopen = () => resolve()));
    let key = app.pair();
    const call = (page: string, action = {}) =>
      new Promise<Frame>((resolve, reject) => {
        ws.onmessage = (e) => resolve(frame.parse(JSON.parse(String(e.data))));
        ws.onclose = () => reject(Error("socket closed"));
        ws.send(JSON.stringify({ v: 1, key, page, ...action }));
      });
    key = (await call("run/1")).token!;
    const draft = { id: "1", questionId: "initial", text: "Use billing" };
    expect((await call("run/1", { draft })).draft).toBe(draft.text);
    const reg = (await call("settings", { work: { kind: "register" } })).workspace!.registration!;
    data.runs[0].questionId = "next";
    app.publish(data);
    const stale = await call("run/1", { draft });
    expect(stale.error).toContain("changed");
    expect(stale.draft).toBeUndefined();
    expect(
      (await call("board", { factoryTask: { title: "Demo", description: "", ready: true } })).error,
    ).toContain("disabled");
    app.revoke(key);
    expect((await fetch(url + "/github/callback?code=example&state=" + reg.state)).status).toBe(
      400,
    );
  } finally {
    app.server.stop(true);
  }
});

test("a transition reaches paired board clients within one second and nobody else", async () => {
  const app = start(new Database(), 0);
  try {
    app.publish(sample(0));
    const url = app.server.url.origin;
    const connect = (key: string, page: string) => {
      const frames: Frame[] = [];
      const ws: WebSocket = Reflect.construct(WebSocket, [
        url.replace("http", "ws") + "/socket",
        { headers: { Origin: url } },
      ]);
      ws.onopen = () => ws.send(JSON.stringify({ v: 1, key, page }));
      ws.onmessage = (e) => frames.push(frame.parse(JSON.parse(String(e.data))));
      return { ws, frames };
    };
    const until = async (done: () => boolean, start = Date.now()) => {
      for (; !done(); await Bun.sleep(5))
        if (Date.now() - start > 1000) throw Error("nothing within one second");
    };
    const board = connect(app.pair(), "board");
    const runs = connect(app.pair(), "runs");
    const stranger = connect("unpaired", "board");
    const refused = new Promise((resolve) => (stranger.ws.onclose = (e) => resolve(e.code)));
    expect(await refused).toBe(4401);
    await until(() => board.frames.length > 0 && runs.frames.length > 0);
    expect(board.frames[0].workItems).toEqual([]);

    const item = app.workItems.add({ title: "Fix totals", kind: "fix", issue: null });
    await until(() => board.frames.at(-1)?.workItems?.[0]?.stage === "inbox");
    const by = { kind: "human" as const, name: "Sam" };
    const before = Date.now();
    app.workItems.apply(item, { type: "move", to: "ready", by }, { specRequiredFor: [] });
    await until(() => board.frames.at(-1)?.workItems?.[0]?.stage === "ready", before);
    app.publish(sample(1));
    await until(() => runs.frames.length > 1);
    expect(runs.frames.filter((f) => f.workItems)).toEqual([]);
    expect(stranger.frames).toEqual([]);
  } finally {
    app.server.stop(true);
  }
});
