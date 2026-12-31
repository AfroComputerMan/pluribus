import { formatError, loadConfig } from "../index";

const yamlDebugVariables = ["LOG_STREAM", "LOG_TOKENS"];
for (const name of yamlDebugVariables) delete process.env[name];

const path = process.argv[2];
if (path) {
  const { errors } = loadConfig(path);
  for (const error of errors ?? []) console.error(formatError(error));
  process.exitCode = errors ? 1 : 0;
} else {
  console.error("usage: bun packages/definition/bin/validate.ts <repo>");
  process.exitCode = 1;
}
