import { loadDefinition, sampleDefinition } from "../../packages/definition";
import { readFactory, detail } from "./github-factory";
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { start } from "./server";
import { sample } from "./sample";
const { PORT, FACTORY_PATH, CLIENT_ORIGIN, MODE } = process.env;
const port = Number(PORT || 4310);
const dir =
  homedir() + "/.local/share/pluribus/" + (FACTORY_PATH ? Bun.hash(FACTORY_PATH) : "sample");
const web =
  MODE === "server"
    ? undefined
    : await (await import("../web/shell")).shell(process.env.SERVER_URL);
if (MODE === "client") {
  Bun.serve({ hostname: "127.0.0.1", port, fetch: web! });
} else {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new Database(dir + "/factory.sqlite");
  const app = start(
    db,
    port,
    web,
    CLIENT_ORIGIN,
    FACTORY_PATH ? (r) => detail(FACTORY_PATH, db, r) : undefined,
  );
  if (process.argv.includes("--revoke")) app.revoke();
  function pair() {
    writeFileSync(dir + "/pair", app.pair(), { mode: 0o600 });
    console.log("Pair within five minutes using the code in " + dir + "/pair");
  }
  pair();
  process.on("SIGHUP", pair);
  let tick = 0;
  async function refresh() {
    try {
      const data = FACTORY_PATH ? await readFactory(FACTORY_PATH, db) : sample(tick++);
      const path = process.env.DEFINITION_PATH || (FACTORY_PATH ? undefined : sampleDefinition);
      if (path) data.definition = loadDefinition(path, db);
      app.publish(data);
    } catch {
      app.stale();
      console.warn("Source unavailable. Retrying.");
    }
    app.refreshFactories();
    setTimeout(refresh, 15000);
  }
  await refresh();
}
console.log("Listening on http://127.0.0.1:" + port);
