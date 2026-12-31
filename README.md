# Pluribus

Open a software factory on a phone or desktop, see which runs need an answer, and
follow a run into its issue, pull request or T3 Code thread. Install the same web
app on both devices. The Bun server owns SQLite and serves the UI by default.

## Run the sample

From a checkout with [Bun](https://bun.sh/) 1.5 and a POSIX shell, run

```sh
bun install --frozen-lockfile
export PATH="$PWD/bin:$PATH"
pluribus
```

Open <http://127.0.0.1:4310/>. The terminal names a private file containing a
single-use pairing code valid for five minutes. Enter it in Connect. The
Orchard sample works without GitHub, T3 Code or a native build. For another
device, send `SIGHUP` to the server process to renew the file. Revoke a device
in Factory settings.

## Run the two parts separately

Install the same checkout and dependencies on each host. Start the server
alone in one terminal and the web client in another. This example keeps both
on one machine.

```sh
CLIENT_ORIGIN=http://127.0.0.1:4312 bin/pluribus server
```

```sh
bin/pluribus client --server http://127.0.0.1:4310
```

Open <http://127.0.0.1:4312/>. `PORT` changes the local listener in any mode.
For separate hosts, pass the server's browser-reachable HTTPS origin to
`--server` and set `CLIENT_ORIGIN` on the server to the exact origin of the
client page, including any nonstandard port. The browser connects directly to
`/socket` on the server. Neither mode needs SSH.

## Connect an existing factory

Run on the host with access to the factory checkout, its session files and
authenticated `gh` and `t3` CLIs. Set `FACTORY_PATH` to the factory directory
within a GitHub checkout. Set `DEFINITION_PATH` to a project containing
`.factory/` or a separate directory containing `factory.yaml`. Use absolute
paths. The external directory lets you describe an active factory without
changing its checkout.

```sh
FACTORY_PATH="$HOME/project/factory" DEFINITION_PATH="$HOME/factory-config" bin/pluribus
```

[Host the app privately with Tailscale](docs/hosting.md) for a persistent
service, installation on devices, updates and rollback. See the
[product overview](docs/product.md), [architecture](docs/technical.md) and
[decision record](docs/adr/0008-installable-factory-client.md).

Home lists every factory and its active work, queue, questions and merges over
the last 30 days. **Add factory** accepts a GitHub repository visible to the
server’s signed-in `gh` account. This reads open issues and pull requests
linked to closed issues. A factory tracks the latest 100 open issues and
backfills recent merges. Adding one never starts agents or grants write access.
The original checkout remains available alongside added factories.

Each factory has its own SQLite board, drafts, grades and history. Device
access is shared. Configure GitHub and paired devices under **Global settings**.
For a repository added through Home, place an optional definition at
`~/.local/share/pluribus/config/<numeric GitHub repository ID>/factory.yaml`
with its worker and automation folders. Private `config/icons.json` can map
`owner/repository` to a small PNG or WebP data URL. Restart to reload icons.

Open a factory and use **Overview → New project** to start a local board, search the repository list,
or paste a GitHub repository URL. A repository name is saved on this server.
Adding it grants no access and starts no automations. The live factory is
configured separately using the checkout and definition paths above.
The live server lists repositories visible to its signed-in GitHub CLI user.
All paired devices share projects, tasks, drafts and settings. Only pair
people you trust. A task starts in Backlog and records status changes and notes.
It does not launch an agent. Link a task to a factory run for its agent notes,
branch, PR and checks. Cards use labels and title keywords to choose a type.
You can set a local task's type yourself. Design cards show existing session
exports when available. The run gallery opens up to 24 images from the first
populated design folder in `upload`, `shots`, `frames`, `png` order. No rendering
job or upload is started. The factory board shows active work and the 12 most
recent merges plus linked or manually moved cards. Drag a card or choose a
column on it. Factory moves only affect Pluribus. Choose **Follow factory**
to resume automatic placement. For a factory question, save an answer in Pluribus
and use **Copy answer** and **Open issue** to post it yourself.

For a separate server behind HTTPS, set `PUBLIC_SERVER_URL` to its external
origin so GitHub can return the browser to the server after registration.
For a private organization app, set `GITHUB_APP_REPOSITORY=org/repo` on the combined
server and open `/?setup=github#settings` on a paired device. Choose only that
repository on GitHub. Pluribus filters installations to that repository and
adds its project with issue publishing off.

For optional issue creation, use **GitHub repositories → Register GitHub App**,
approve the private app on GitHub, install it on selected repositories and
refresh the list. Enable issue creation per project in Factory settings.
Each submission requires confirmation. The app requests issue write access.
When the server is set to [follow GitHub](docs/hosting.md#follow-github), it
requests write access to contents, issues and pull requests, read access to
checks, actions and metadata, and the events `issues`, `issue_comment`,
`pull_request`, `pull_request_review`, `check_suite` and `workflow_run`.
The active factory and its declared repositories stay read-only. Keep the
server's SQLite file private. It contains the app signing key after registration.

Click the update time to check the WebSocket response and source age. The
check also opens when the server stops answering or data becomes stale.
Connectors shows detected providers and MCP servers by name and state.
Set `CONNECTOR_DIR` to a private external definition directory for shared
custom endpoints. The server checks public HTTPS endpoints with HEAD,
without credentials or redirects. Checks do not invoke tools or modify agents.

Grading starts only when you confirm **Grade run**. It sends the transcript to
the host's signed-in Claude subscription with tools disabled. The result must
quote the transcript exactly for each scorer. Check that sharing the run is
appropriate before grading.

Run `bun test apps packages` and `bun run tsc -p apps` for the web release.
For the browser check, run `bunx playwright install chromium --only-shell`
once or set `CHROMIUM_PATH` to an existing Chromium executable. Then run
`bun tests/factory-browser.ts`. It pairs both modes with isolated sample data,
watches a run change and restarts each server while the page stays open.

## Project layout

The repository is moving to a Bun workspace of `apps/*` and `packages/*`. Rows
marked *Legacy* belong to the Tauri desktop app, which stays until PLU-133.

| Path | What's there |
|------|--------------|
| `apps/server/` | Bun server: owns SQLite, reads GitHub and T3 Code, answers the web app over one WebSocket |
| `apps/web/` | Installable React web app for phone and desktop |
| `packages/definition/` | Loader and JSON Schemas for factory definition files, and the Orchard sample |
| `packages/protocol/` | Zod schemas for the messages between server and web app |
| `bin/pluribus` | Launcher for the combined, server and client modes |
| `deploy/` | systemd unit and restart script for [hosting](docs/hosting.md) |
| `docs/adr/` | Architecture Decision Records |
| `docs/plans/` | Design & implementation plans |
| `src/` | *Legacy.* React 19 + TypeScript frontend (assistant-ui) |
| `src/lib/providers/` | *Legacy.* Backend providers + model-driven registry (agent-sdk, codex, pi) |
| `src/lib/orchestration/` | *Legacy.* Orchestrated adapter, agent registry, process manager, concurrency |
| `src-tauri/` | *Legacy.* Rust (Tauri 2) backend |
| `src-tauri/src/pi/` | *Legacy.* Pi RPC bridge: service, transport, Docker, clone, diff, commands |
| `src-tauri/src/codex/` | *Legacy.* Codex backend bridge |
| `src-tauri/migrations/` | *Legacy.* SQLite schema migrations (`pluribus.db`) |
| `sidecar/agent-sdk-bridge/` | *Legacy.* Bun sidecar running `@anthropic-ai/claude-agent-sdk` |
| `docker/sandbox-base/` | *Legacy.* `pi-base` sandbox image (Node + Pi) |

## Legacy desktop application

The remaining sections describe the earlier Tauri application. Its build
commands apply only to that code.

### Engines / backends

The frontend selects a backend per agent via a **provider registry**
(`src/lib/providers/provider-registry.ts`). Selection is **model-driven**: the
registry resolves which provider handles a given model id (`getProviderForModel`), then
delegates the session to it. Three providers are registered today (see
`src/components/RuntimeProvider.tsx`):

- **Agent SDK** (`agent-sdk-provider.ts`) — talks to a compiled **Bun sidecar**
  (`sidecar/agent-sdk-bridge/`) that runs `@anthropic-ai/claude-agent-sdk` and
  streams `SDKMessage` events as NDJSON over stdin/stdout. Shipped as a Tauri
  `externalBin` (`binaries/agent-sdk-bridge`).
- **Codex** (`codex-provider.ts`) — drives a Codex backend through Rust commands
  (`src-tauri/src/codex/`) over a Tauri `Channel`.
- **Pi** (`pi-provider.ts`) — the strategic backend. Drives the Pi coding-agent
  harness via `pi --mode rpc`, brokered by the Rust `src-tauri/src/pi/` bridge.
  Each Pi agent runs in a **per-agent Docker sandbox** (driven over
  `docker exec` via bollard) operating on a **per-agent `git clone --local`** of
  the source repo. The sandbox is the safety boundary (no per-tool approval
  popups); changes are reviewed via a post-run clone diff. A host transport
  (`pi` as a tokio child, no container) exists as a dev fallback. See
  [ADR 0002](docs/adr/0002-sandbox-as-safety-boundary.md) and
  [ADR 0005](docs/adr/0005-pi-rpc-protocol.md).

> **Status.** All three providers are wired into the runtime. The Pi backend is
> the actively-developed direction and is currently a POC (one agent per
> sandbox; sandbox transport selected by the `global_settings.pi_sandbox` DB
> row, with the Settings UI toggle deferred — see CONTEXT.md "Implementation
> notes"). Per CONTEXT.md, the older provider/engine model (and the Tauri shell
> plugin) is intended to be retired once Pi supersedes it.

### Architecture

```
React / assistant-ui  ──IPC──►  Tauri (Rust) backend  ──►  agent processes
   (frontend view)               (authoritative)            (Pi / Codex / sidecar)
        │                              │
        └──────────  SQLite (pluribus.db)  ──────────┘
```

- **Frontend** (`src/`): assistant-ui runtime + a provider/orchestration layer
  (`src/lib/providers/`, `src/lib/orchestration/`) that chooses a backend per
  agent and renders streamed events.
- **Rust backend** (`src-tauri/`): authoritative over agent lifecycle and
  status (survives webview reloads). The `src-tauri/src/pi/` bridge spawns and
  supervises Pi, manages Docker sandboxes and per-agent clones, and computes the
  post-run diff. See [ADR 0003](docs/adr/0003-rust-authoritative-orchestration.md).
- **Persistence**: SQLite via `tauri-plugin-sql`, migrations in
  `src-tauri/migrations/`.

### Build & development

Package manager is **bun**. (See [CLAUDE.md](CLAUDE.md) / [AGENTS.md](AGENTS.md)
for full conventions.)

```bash
bun install               # install JS dependencies

# Compile the Bun sidecar binary (required before a Tauri production build)
bun run build:sidecar     # outputs to src-tauri/binaries/ with host-triple suffix

cargo tauri dev           # dev: Vite on :1420 + Tauri window (or: bun run tauri dev)
bun run dev               # frontend-only Vite dev server (no Tauri window)

bun run build             # build:sidecar + tsc + vite build
cargo tauri build         # production desktop build
```

The Pi sandbox backend additionally needs Docker and the base image:

```bash
docker build --target pi-base -t pluribus-pi-sandbox:base docker/sandbox-base
```

`vitest` is installed (`bun run vitest`); there is a `tests/` directory.

## Documentation

- [CLAUDE.md](CLAUDE.md) — guidance for Claude Code working in this repo
- [CONTEXT.md](CONTEXT.md) — domain glossary + implementation notes (single source of truth for terminology)
- [AGENTS.md](AGENTS.md) — repository guidelines (structure, style, build/test, PRs)
- [PROJECT_INDEX.md](PROJECT_INDEX.md) — file-level index of the codebase
- [docs/adr/](docs/adr/) — Architecture Decision Records (backend language, sandbox boundary, orchestration, provisioning, Pi RPC protocol)
- [docs/agents/](docs/agents/) — agent workflow docs (issue tracker, triage labels, domain)
