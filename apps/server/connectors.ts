import { Resolver } from "node:dns/promises";
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { BlockList, isIPv4, isIP } from "node:net";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { connect } from "node:tls";
import type { Factory } from "../../packages/protocol";

const reserved = new BlockList();
for (const range of [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
]) {
  const [base, bits] = range.split("/");
  reserved.addSubnet(base, Number(bits));
}
function endpoint(raw: string) {
  const url = URL.parse(raw);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    raw.length > 2048 ||
    isIP(url.hostname) ||
    !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname)
  )
    throw Error("Use a public HTTPS hostname without credentials, port or query.");
  return url;
}

function head(host: string, ip: string, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect(
      { host: ip, port: 443, servername: host, rejectUnauthorized: true },
      () => {
        socket.write(`HEAD ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
      },
    );
    const timer = setTimeout(() => socket.destroy(), 2500);
    let status = "";
    socket.on("data", (chunk) => {
      status += chunk.toString("ascii", 0, 16);
      if (status.length >= 12) {
        resolve(Number(/^HTTP\/1\.[01] (\d{3})/.exec(status)?.[1]));
        socket.destroy();
      }
    });
    socket.on("error", reject);
    socket.on("close", () => {
      clearTimeout(timer);
      resolve(0);
    });
  });
}

export async function reachable(
  raw: string,
  resolve = (host: string) => new Resolver({ timeout: 1500, tries: 1 }).resolve4(host),
  probe = head,
) {
  try {
    const url = endpoint(raw);
    const addresses = await resolve(url.hostname);
    if (!addresses.length || addresses.some((ip) => !isIPv4(ip) || reserved.check(ip)))
      return false;
    const code = await probe(url.hostname, addresses[0], url.pathname);
    return code >= 200 && code < 600 && !(code >= 300 && code < 400);
  } catch {
    return false;
  }
}

const storage = {
  read(file: string) {
    if (!existsSync(file)) return;
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 2_000_000) throw Error("Invalid connector file");
    return readFileSync(file, "utf8");
  },
  save(file: string, text: string) {
    const next = file + "." + crypto.randomUUID();
    writeFileSync(next, text, { mode: 0o600, flag: "wx" });
    renameSync(next, file);
  },
};
type Action = { add?: { name: string; url: string }; check?: string; remove?: string };
const validName = (name: string) => /^[\w][\w .-]{0,63}$/.test(name) && name === name.trim();
type Entry = { url: string; "x-reachable"?: boolean };
type Row = { name: string; state: string; custom?: boolean };
export async function connectors(
  path: string | undefined,
  factory: Factory,
  action?: Action,
  files = storage,
): Promise<Row[]> {
  const names = new Map<string, string>();
  if (factory.newIssue || factory.runs.some((r) => r.issue))
    names.set(
      "GitHub",
      factory.warning?.includes("GitHub unavailable") ? "Unavailable" : "Read only",
    );
  if (factory.runs.some((r) => r.thread))
    names.set("T3 Code", factory.warning?.includes("T3 unavailable") ? "Unavailable" : "In use");
  const models = factory.runs.map((r) => r.model).join(" ");
  if (/claude|opus|sonnet|haiku/i.test(models)) names.set("Anthropic", "In use");
  if (/gpt|codex|\bo[134]\b/i.test(models)) names.set("OpenAI", "In use");
  function configured(name: string) {
    if (!names.has(name)) names.set(name, "Configured");
  }
  for (const c of factory.definition?.connectors ?? []) configured(c.name);
  function readMcp(file: string) {
    try {
      const text = files.read(file);
      if (!text) return;
      const servers = file.endsWith(".toml")
        ? (Bun.TOML.parse(text) as { mcp_servers?: unknown }).mcp_servers
        : JSON.parse(text).mcpServers;
      for (const [name, server] of Object.entries(servers ?? {})) {
        if (
          server &&
          typeof server === "object" &&
          !("enabled" in server && server.enabled === false)
        )
          configured(name);
      }
    } catch {
      return;
    }
  }
  if (process.env.FACTORY_PATH && factory.newIssue) {
    readMcp(join(process.env.FACTORY_PATH, "../.mcp.json"));
    if (names.has("Anthropic")) readMcp(join(homedir(), ".claude.json"));
    if (names.has("OpenAI"))
      readMcp(join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "config.toml"));
  }
  const rows: Row[] = [...names].map(([name, state]) => ({ name, state }));
  if (!path) {
    if (action) throw Error("Custom connectors need an external definition directory.");
    return rows;
  }
  if (process.env.FACTORY_PATH) {
    const checkout = dirname(realpathSync(process.env.FACTORY_PATH));
    const rel = relative(checkout, realpathSync(path));
    if (rel !== ".." && !rel.startsWith(".." + sep))
      throw Error("CONNECTOR_DIR must be outside the factory checkout.");
  }
  const file = join(path, "pluribus-connectors.json");
  function load(): Map<string, Entry> {
    const raw = files.read(file);
    if (raw === undefined) return new Map();
    try {
      const data = JSON.parse(raw);
      if (
        Object.keys(data).length !== 1 ||
        !data.mcpServers ||
        typeof data.mcpServers !== "object" ||
        Array.isArray(data.mcpServers)
      )
        throw Error();
      const entries = new Map(Object.entries<Entry>(data.mcpServers));
      for (const [name, server] of entries) {
        if (
          !validName(name) ||
          typeof server?.url !== "string" ||
          ("x-reachable" in server && typeof server["x-reachable"] !== "boolean")
        )
          throw Error();
        endpoint(server.url);
      }
      return entries;
    } catch {
      throw Error("Invalid custom connector file");
    }
  }
  let entries = load();
  if (action) {
    if (action.add) {
      const { name, url } = action.add;
      if (!validName(name) || names.has(name) || entries.has(name) || entries.size >= 100)
        throw Error("Use a unique connector name, up to 64 characters.");
      entries.set(name, { url: endpoint(url).href });
    } else if (action.check) {
      const name = action.check;
      const entry = entries.get(name);
      if (!entry) throw Error("Unknown connector");
      const ok = await reachable(entry.url);
      entries = load();
      if (entries.get(name)?.url !== entry.url) throw Error("Connector changed");
      entries.set(name, { ...entry, "x-reachable": ok });
    } else if (!action.remove || !entries.delete(action.remove)) throw Error("Unknown connector");
    files.save(file, JSON.stringify({ mcpServers: Object.fromEntries(entries) }, null, 2) + "\n");
  }
  for (const [name, entry] of entries) {
    const ok = entry["x-reachable"];
    rows.push({
      name,
      custom: true,
      state: ok === undefined ? "Not checked" : ok ? "Reachable" : "Unreachable",
    });
  }
  return rows;
}
