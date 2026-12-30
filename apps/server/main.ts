import { kira } from "./kira";
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { start } from "./server";
import { sample } from "./sample";
const { PORT, FACTORY_PATH, CLIENT_ORIGIN, MODE } = process.env;
const port = Number(PORT || 4310);
const dir =
  homedir() + "/.local/share/pluribus/" + (FACTORY_PATH ? Bun.hash(FACTORY_PATH) : "sample");
let web;
if (MODE !== "server") {
  const root = import.meta.dir + "/../web/";
  const build = await Bun.build({
    entrypoints: [root + "app.tsx"],
    minify: true,
    target: "browser",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  if (!build.success) throw new AggregateError(build.logs);
  web = (req: Request) => {
    const path = new URL(req.url).pathname;
    if (path === "/")
      return new Response(Bun.file(root + "index.html"), {
        headers: { "Cache-Control": "no-store" },
      });
    const asset = build.outputs.find((o) => o.path === "." + path);
    return asset
      ? new Response(asset, {
          headers: { "Cache-Control": "no-store", "Content-Type": asset.type },
        })
      : new Response(null, { status: 404 });
  };
}
if (MODE === "client") {
  Bun.serve({ hostname: "127.0.0.1", port, fetch: web! });
} else {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new Database(dir + "/factory.sqlite");
  const app = start(db, port, web, CLIENT_ORIGIN);
  if (process.argv.includes("--revoke")) app.revoke();
  writeFileSync(dir + "/pair", app.pair(), { mode: 0o600 });
  console.log("Pair within five minutes using the code in " + dir + "/pair");
  let tick = 0;
  async function refresh() {
    try {
      app.publish(FACTORY_PATH ? await kira(FACTORY_PATH, db) : sample(tick++));
    } catch {
      console.warn("Source unavailable. Retrying.");
    }
    setTimeout(refresh, 15000);
  }
  await refresh();
}
console.log("Listening on http://127.0.0.1:" + port);
