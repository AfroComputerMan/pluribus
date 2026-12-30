import type { Database } from "bun:sqlite";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Ajv from "ajv/dist/2020";
import { parseDocument } from "yaml";
import { definition } from "../protocol";

export type Definition = ReturnType<typeof definition.parse>;
export const sampleDefinition = join(import.meta.dir, "sample");
const schemas = join(import.meta.dir, "schemas");
const validator = new Ajv({ strict: false });
for (const file of readdirSync(schemas))
  if (file.endsWith(".schema.json"))
    validator.addSchema(JSON.parse(readFileSync(join(schemas, file), "utf8")), file);

const types = {
  "factory.yaml": "factory",
  "workers/*/worker.md": "worker",
  "automations/*/automation.md": "automation",
  "benchmarks/*/suite.yaml": "benchmark-suite",
  "benchmarks/*/tasks/*.yaml": "benchmark-task",
  "scorers/*/scorer.md": "scorer",
  "webhooks/*.yaml": "webhook",
  "runners/*.yaml": "runner",
  "imports/*.{yaml,yml}": "import",
  "settings/*.yaml": "settings",
  "warp-factory-component-exports.yaml": "component-exports",
};

type Trigger = { provider: string; event: string; schedule?: { cron: string } };
function empty(): Definition {
  return {
    name: "Definition unavailable",
    description: "",
    version: "",
    repositories: [],
    workers: [],
    automations: [],
    benchmarks: [],
    scorers: [],
    files: [],
  };
}
function read(dir: string) {
  const out = empty();
  let foremen = 0;
  for (const [pattern, type] of Object.entries(types)) {
    const files =
      type === "factory"
        ? [pattern]
        : [...new Bun.Glob(pattern).scanSync({ cwd: dir, followSymlinks: false })].sort();
    for (const file of files) {
      const path = join(dir, file);
      if (!existsSync(path) || !lstatSync(path).isFile())
        throw Error(file + ": expected a regular file");
      const source = readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
      let yaml = source;
      if (file.endsWith(".md")) {
        const block = /^---\n([\s\S]*?)^---[ \t]*$/m.exec(source);
        if (!block || block.index !== 0)
          throw Error(file + ": expected YAML frontmatter between --- lines");
        if (type === "scorer" && !source.slice(block[0].length).trim())
          throw Error(file + ": missing rubric");
        yaml = block[1].trim() ? block[1] : "{}";
      }
      const doc = parseDocument(yaml, { prettyErrors: false });
      const problem = doc.errors[0] ?? doc.warnings[0];
      if (problem) {
        const line =
          yaml.slice(0, problem.pos[0]).split("\n").length + Number(file.endsWith(".md"));
        throw Error(file + " line " + line + ": " + problem.code);
      }
      const data = doc.toJS({ maxAliasCount: 50 });
      const validate = validator.getSchema(type + ".schema.json")!;
      if (!validate(data)) {
        const error = validate.errors![0];
        throw Error(file + " " + error.instancePath + ": " + error.message);
      }
      out.files.push(file);
      for (const scope of [data, data.workerDefaults, data.scorerDefaults]) {
        for (const [name, server] of Object.entries(scope?.mcpServers ?? {})) {
          if (!server || typeof server !== "object") continue;
          (out.connectors ??= []).push({
            name,
            description: file,
            detail: "url" in server ? "HTTP" : "stdio",
          });
        }
      }
      if (type === "factory") {
        out.name = data.name;
        out.version = data.schemaVersion;
        out.description = data.description ?? "";
        out.repositories = data.repositories.map(
          (r: { owner: string; name: string }) => r.owner + "/" + r.name,
        );
        continue;
      }
      const entry = {
        name: data.displayName ?? data.name ?? file.split("/")[1],
        description: data.description ?? "",
        detail: "",
      };
      if (type === "worker") {
        if (data.workerRole === "foreman") foremen++;
        entry.detail = [data.workerRole ?? "custom", data.model].filter(Boolean).join(" · ");
        out.workers.push(entry);
      } else if (type === "automation") {
        const triggers = data.triggers
          ?.map((t: Trigger) =>
            t.schedule ? t.schedule.cron + " UTC" : t.provider + " · " + t.event,
          )
          .join(", ");
        entry.detail =
          typeof data["x-schedule"] === "string" ? data["x-schedule"] : (triggers ?? "Inherited");
        entry.description = [
          data.worker ?? data.stage ?? "Foreman",
          data.enabled === false ? "Disabled" : "",
        ]
          .filter(Boolean)
          .join(" · ");
        out.automations.push(entry);
      } else if (type === "scorer") {
        entry.detail =
          data.scopeMode ?? data.workers?.join(", ") ?? data.stages?.join(", ") ?? "Inherited";
        out.scorers.push(entry);
      } else if (type === "benchmark-suite") {
        entry.detail = data.scopeMode ?? data.worker ?? data.stage;
        out.benchmarks.push({
          ...entry,
          result: typeof data["x-result"] === "string" ? data["x-result"] : undefined,
        });
      }
    }
  }
  if (foremen !== 1) throw Error("workers/: expected exactly one local foreman");
  return definition.parse(out);
}

export function loadDefinition(path: string, db: Database): Definition {
  const dir = resolve(path, existsSync(join(path, ".factory")) ? ".factory" : ".");
  db.run("CREATE TABLE IF NOT EXISTS definitions(path TEXT PRIMARY KEY, data TEXT)");
  const old = db
    .query<{ data: string }, [string]>("SELECT data FROM definitions WHERE path=?")
    .get(dir);
  let next: Definition;
  try {
    next = read(dir);
  } catch (error) {
    const warning = error instanceof Error ? error.message : "Invalid definition";
    const previous = old ? definition.parse(JSON.parse(old.data)) : empty();
    return { ...previous, warning };
  }
  const data = JSON.stringify(next);
  if (data !== old?.data) db.run("INSERT OR REPLACE INTO definitions VALUES (?,?)", [dir, data]);
  return next;
}
