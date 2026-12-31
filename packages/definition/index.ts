import type { Database } from "bun:sqlite";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import Ajv, { type ErrorObject } from "ajv/dist/2020";
import { isAlias, isMap, isNode, isScalar, isSeq, parseDocument, type Document } from "yaml";
import { definition } from "../protocol";
import { resolveConfig, type FactoryConfig, type Source, type Trigger } from "./resolve";

export type Definition = ReturnType<typeof definition.parse>;
export const sampleDefinition = join(import.meta.dir, "sample");
const schemas = join(import.meta.dir, "schemas");
const validator = new Ajv({ strict: false, strictNumbers: true, allErrors: true });
for (const file of readdirSync(schemas))
  if (file.endsWith(".schema.json"))
    validator.addSchema(JSON.parse(readFileSync(join(schemas, file), "utf8")), file);
const mapsWithAuthorsKeys = new Set([
  "mcpServers",
  "params",
  "bundles",
  "staffing",
  "workers",
  "gateOverrides",
  "stages",
]);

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
  "policy.yaml": "policy",
  "skills/*/SKILL.md": "skill",
};

export type LoadError = { file: string; pointer: string; message: string };
export const formatError = ({ file, pointer, message }: LoadError) =>
  [file, pointer].filter(Boolean).join(" ") + ": " + message;

type Fail = (message: string, pointer?: string) => void;
function locate(doc: Document, { instancePath, params }: ErrorObject) {
  const follow = (node: unknown) => (isAlias(node) ? node.resolve(doc) : node);
  const unescaped = (key: string) => key.replaceAll("~1", "/").replaceAll("~0", "~");
  const path = instancePath.split("/").slice(1).map(unescaped);
  let pointer = "";
  let isShown = true;
  let node: unknown = doc.contents;
  let offset: number | undefined;
  for (const [depth, key] of [...path, params.additionalProperty].entries()) {
    const parent = follow(node);
    const isKey = (name: unknown) => isScalar(name) && String(name.value) === key;
    const pair = isMap(parent) && parent.items.find((item) => isKey(follow(item.key)));
    const child = isSeq(parent) ? parent.items[Number(key)] : pair && pair.key;
    if (!isNode(child)) break;
    offset = child.range?.[0];
    isShown &&= depth < path.length && !(pair && mapsWithAuthorsKeys.has(path[depth - 1]));
    if (isShown) pointer += "/" + key;
    node = pair ? pair.value : child;
  }
  return { pointer, offset };
}

function parseFile(dir: string, file: string, type: string, fail: Fail) {
  const path = join(dir, file);
  if (!existsSync(path) || !lstatSync(path).isFile()) return fail("expected a regular file");
  let source;
  try {
    source = readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
  } catch {
    return fail("cannot be read");
  }
  let yaml = source;
  let body: string | undefined;
  if (file.endsWith(".md")) {
    const block = /^---\n([\s\S]*?)^---[ \t]*$/m.exec(source);
    if (!block || block.index !== 0) return fail("expected YAML frontmatter between --- lines");
    body = source.slice(block[0].length + 1);
    if (type === "scorer" && !body.trim()) fail("missing rubric");
    yaml = block[1].trim() ? block[1] : "{}";
  }
  const doc = parseDocument(yaml, { prettyErrors: false, logLevel: "error" });
  const line = (offset: number) =>
    `line ${yaml.slice(0, offset).split("\n").length + Number(file.endsWith(".md"))}: `;
  const problems = [...doc.errors, ...doc.warnings];
  for (const { pos, code } of problems) fail(line(pos[0]) + code);
  if (problems.length) return;
  let data;
  try {
    data = doc.toJS({ maxAliasCount: 50 });
  } catch {
    return fail("an alias has no anchor or expands too far");
  }
  const validate = validator.getSchema(type + ".schema.json")!;
  if (validate(data)) return body === undefined ? data : { ...data, body };
  for (const error of validate.errors!) {
    if (error.keyword === "if") continue;
    const { pointer, offset } = locate(doc, error);
    fail((offset === undefined ? "" : line(offset)) + error.message, pointer);
  }
}

function parse(dir: string) {
  const sources: Source[] = [];
  const errors: LoadError[] = [];
  const isFolder = existsSync(dir + "/.");
  const find = (pattern: string, type: string) => {
    if (type === "factory") return [pattern];
    if (!isFolder) return [];
    if (type === "policy")
      return lstatSync(join(dir, pattern), { throwIfNoEntry: false }) ? [pattern] : [];
    return [...new Bun.Glob(pattern).scanSync({ cwd: dir, followSymlinks: false })].sort();
  };
  for (const [pattern, type] of Object.entries(types)) {
    let files: string[] = [];
    try {
      files = find(pattern, type);
    } catch {
      errors.push({ file: pattern.split("*")[0], pointer: "", message: "cannot be read" });
    }
    for (const file of files) {
      const data = parseFile(dir, file, type, (message, pointer = "") => {
        errors.push({ file, pointer, message });
      });
      const name = file.endsWith(".md") ? basename(dirname(file)) : basename(file, ".yaml");
      if (data) sources.push({ type, file, name, data });
    }
  }
  const foremen = sources.filter(
    ({ type, data }) => type === "worker" && data.workerRole === "foreman",
  );
  const unsure = !foremen.length && errors.some(({ file }) => file.startsWith("workers/"));
  if (foremen.length !== 1 && !unsure)
    errors.push({ file: "workers/", pointer: "", message: "expected exactly one local foreman" });
  return { sources, errors };
}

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
  const { sources, errors } = parse(dir);
  if (errors.length) throw Error(formatError(errors[0]));
  const out = empty();
  for (const { type, file, data } of sources) {
    out.files.push(file);
    if (type === "skill") continue;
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
  return definition.parse(out);
}

const folder = (path: string) =>
  resolve(path, existsSync(join(path, ".factory")) ? ".factory" : ".");

export function loadConfig(
  path: string,
): { config: FactoryConfig; errors?: undefined } | { config?: undefined; errors: LoadError[] } {
  const { sources, errors } = parse(folder(path));
  return errors.length ? { errors } : { config: resolveConfig(sources) };
}

export function loadDefinition(path: string, db: Database): Definition {
  const dir = folder(path);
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
