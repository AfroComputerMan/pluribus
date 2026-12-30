import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { loadDefinition, sampleDefinition } from "./index";

test("project and standalone definitions validate child files and keep the last safe snapshot", () => {
  const db = new Database();
  const scratch = join(homedir(), ".cache/agent-scratch");
  mkdirSync(scratch, { recursive: true });
  const project = mkdtempSync(join(scratch, "factory-"));
  const dir = join(project, ".factory");
  const worker = join(dir, "workers/lead/worker.md");
  mkdirSync(join(dir, "workers/lead"), { recursive: true });
  try {
    writeFileSync(
      join(dir, "factory.yaml"),
      'schemaVersion: "0.2.0"\nname: Orchard Sample\nrepositories: []\nworkerDefaults: {}\nsecrets: [PRIVATE_CONFIG]',
    );
    writeFileSync(
      worker,
      "---\nworkerRole: foreman\nmcpServers: {docs: {url: https://example.org/PRIVATE}}\n---\nPRIVATE_PROMPT",
    );
    const good = loadDefinition(project, db);
    expect(good.workers[0].name).toBe("lead");
    expect(good.connectors?.[0]?.name).toBe("docs");
    expect(JSON.stringify(good)).not.toContain("PRIVATE");
    writeFileSync(worker, "---\nworkerRole: unknown\n---");
    const bad = loadDefinition(dir, db);
    expect(bad.warning).toContain("workers/lead/worker.md");
    expect(bad.warning).toContain("workerRole");
    expect(bad.workers).toEqual(good.workers);
    writeFileSync(worker, "---\nworkerRole: [invalid\n---");
    expect(loadDefinition(project, db).warning).toContain("line");
    expect(loadDefinition(sampleDefinition, db).benchmarks[0].name).toBe("Receipt checks");
  } finally {
    unlinkSync(worker);
    unlinkSync(join(dir, "factory.yaml"));
    for (const path of [join(dir, "workers/lead"), join(dir, "workers"), dir, project])
      rmdirSync(path);
  }
});
