import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { start, send } from "./server";
import { frame, apply } from "../../packages/protocol";
import { sample } from "./sample";
test("pair once, replay changes and removals across a drop, replace a foreign cursor", async () => {
  const app = start(new Database(":memory:"), 0);
  try {
    const url = app.server.url.origin;
    const read = (
      key: string,
      since?: { log: string; seq: number },
      origin = url,
    ) =>
      new Promise<any>((resolve, reject) => {
        const ws = new (
          WebSocket as unknown as new (
            url: string,
            options: { headers: { Origin: string } },
          ) => WebSocket
        )(url.replace("http", "ws") + "/socket", {
          headers: { Origin: origin },
        });
        ws.onopen = () =>
          ws.send(JSON.stringify({ key, v: 1, page: "runs", since }));
        ws.onmessage = (e) => {
          resolve(frame.parse(JSON.parse(String(e.data))));
          ws.close();
        };
        ws.onclose = (e) => resolve(e.code);
        ws.onerror = () => reject(Error("upgrade refused"));
      });
    app.publish(sample(0));
    await expect(
      read("bad", undefined, "https://example.org"),
    ).rejects.toThrow();
    expect(await read("")).toBe(4401);
    const code = app.pair();
    const first = await read(code);
    expect(await read(code)).toBe(4401);
    const { token, seq, log } = first;
    app.publish(sample(1));
    const latest = sample(2);
    latest.runs.pop();
    app.publish(latest);
    const delta = await read(token, { seq, log });
    expect(delta.reset).toBe(false);
    expect(apply(first, delta).runs).toEqual(
      JSON.parse(
        JSON.stringify(latest.runs.map((r) => ({ ...r, events: [] }))),
      ),
    );
    expect((await read(token, { seq: delta.seq, log })).runs).toEqual([]);
    expect((await read(token, { seq, log: "other" })).reset).toBe(true);
    app.revoke();
    expect(await read(token)).toBe(4401);
    expect(await read(app.pair(-1))).toBe(4401);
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
