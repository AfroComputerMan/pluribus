import { test, expect } from "bun:test";
import { connectors, reachable } from "./connectors";
import type { Factory } from "../../packages/protocol";

test("a connector probe pins public DNS and rejects local answers, credentials and redirects", async () => {
  const url = "https://example.org/mcp";
  const calls: string[] = [];
  const probe = async (host: string, ip: string, path: string) => {
    calls.push([host, ip, path].join(" "));
    return 302;
  };
  for (const ip of [
    "127.0.0.1",
    "10.1.2.3",
    "169.254.169.254",
    "100.64.3.4",
    "192.0.2.10",
    "::1",
    "::ffff:127.0.0.1",
    "224.2.1.3",
  ])
    expect(await reachable(url, async () => [ip], probe)).toBe(false);
  for (const bad of [
    "https://user:pass@example.org",
    "https://example.org:1234",
    "http://example.org",
    "https://[::1]/",
    "https://example.org/?token=x",
  ])
    expect(await reachable(bad, async () => ["8.8.8.8"], probe)).toBe(false);
  expect(await reachable(url, async () => ["8.8.8.8"], probe)).toBe(false);
  expect(calls).toEqual(["example.org 8.8.8.8 /mcp"]);
  expect(
    await reachable(
      url,
      async () => ["8.8.8.8"],
      async () => 401,
    ),
  ).toBe(true);
});

test("custom MCP settings persist across clients and the list never exposes endpoint data", async () => {
  const store = new Map<string, string>();
  const files = {
    read: (f: string) => store.get(f),
    save: (f: string, data: string) => {
      store.set(f, data);
    },
  };
  const factory = { name: "Sample", runs: [], stages: [], edges: [] } satisfies Factory;
  const dir = "/sample";
  const add = { name: "Example", url: "https://example.org/mcp" };
  await connectors(dir, factory, { add }, files);
  const list = await connectors(dir, factory, undefined, files);
  expect(list).toEqual([{ name: "Example", state: "Not checked", custom: true }]);
  expect(JSON.parse(store.get(dir + "/pluribus-connectors.json")!).mcpServers.Example.url).toBe(
    add.url,
  );
  expect(await connectors(dir, factory, { remove: add.name }, files)).toEqual([]);
  await expect(connectors(undefined, factory, { add }, files)).rejects.toThrow();
});
test("only names and states leave the host", async () => {
  const factory: Factory = {
    name: "Sample",
    newIssue: "https://github.com/sample/demo/issues/new",
    runs: [
      {
        id: "1",
        title: "test",
        stage: "active",
        model: "gpt-5",
        thread: "https://app.t3.codes/threads/sample",
        events: [],
      },
    ],
    stages: [],
    edges: [],
  };
  const before = process.env.FACTORY_PATH;
  try {
    process.env.FACTORY_PATH = "/sandbox/factory";
    const files = {
      read: (f: string) =>
        f.endsWith(".toml")
          ? '[mcp_servers.notes]\ncommand="private"\n[mcp_servers.disabled]\nenabled=false'
          : JSON.stringify({ mcpServers: { calendar: { headers: { Secret: "private" } } } }),
      save: () => {
        throw Error();
      },
    };
    const result = await connectors(undefined, factory, undefined, files);
    expect(result).toEqual([
      { name: "GitHub", state: "Read only" },
      { name: "T3 Code", state: "In use" },
      { name: "OpenAI", state: "In use" },
      { name: "calendar", state: "Configured" },
      { name: "notes", state: "Configured" },
    ]);
  } finally {
    if (before === undefined) delete process.env.FACTORY_PATH;
    else process.env.FACTORY_PATH = before;
  }
});
