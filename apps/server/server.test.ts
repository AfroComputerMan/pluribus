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
    const delta = await read(token, { seq, log });
    expect(delta.reset).toBe(false);
    expect(delta.removed).toEqual(["9"]);
    expect(apply(first, delta).runs.map((r) => [r.id, r.title, r.stage])).toEqual(
      latest.runs.map((r) => [r.id, r.title, r.stage]),
    );
    expect((await read(token, { seq: delta.seq, log })).runs).toEqual([]);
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
