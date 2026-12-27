# CodePapr System Design

> This guide describes communication and state ownership across desktop, CLI and the local host.
> TypeScript-side topics — context layering, memory, cache partitions, TodoList, sub-agents — live in `docs/adr/ADR-001` … `ADR-016`, `docs/web/context-architecture.en.html`, and `docs/USAGE.en.md`.

## 1. Positioning

CodePapr is a local-first coding agent runtime built from cooperating components.

- domain capabilities (filesystem, Git, shell, LSP, symbols, SQLite, snapshots, MCP, web, agent runtime) are implemented in the library crate `codepapr-core`;
- the only process that serves them is `codepapr-server`;
- the desktop (Tauri) app and the CLI are both **JSON-RPC clients**.

Rationale and trade-offs: [ADR-012](./adr/ADR-012-host-client-split.md).

## 2. Process topology

```
  ┌──────────────────────────┐        ┌──────────────────────────┐
  │  Desktop  bin: codepapr  │        │  CLI  bin: codepapr-cli  │
  │  WebView: React + Monaco │        │  ping/doctor/status/git/ │
  │  @codepapr/core agent    │        │  fs/shell/lsp/chat/run   │
  │  src-tauri/src/host.rs   │        └────────────┬─────────────┘
  └────────────┬─────────────┘                     │
               │   JSON-RPC 2.0 (line-delimited)   │
               │   TCP 127.0.0.1   or   stdio      │
               └──────────────┬────────────────────┘
                              ▼
         ┌────────────────────────────────────────┐
         │  codepapr-server  (host)                │
         │  main.rs   : --port / --port-file /     │
         │              stdio                      │
         │  handler.rs → RPC routing               │
         │  tasks.rs  : serial task queue          │
         └──────────────────┬─────────────────────┘
                            ▼
         ┌────────────────────────────────────────┐
         │  codepapr-core  (domain library)        │
         │  workspace_fs  git_operations  shell    │
         │  lsp / lsp_fallback / symbol_provider   │
         │  db (SQLite)  snapshot  mcp_host  web   │
         │  agent_runtime → Node agent-runtime.mjs│
         └────────────────────────────────────────┘
```

Four kinds of executables are involved at runtime: clients (`codepapr` / `codepapr-cli`), the host (`codepapr-server`), the Node agent sidecar (`agent-runtime.mjs`, launched by **the host**), and the child processes the host manages (LSP servers, shells, MCP stdio servers).

## 3. Packages and crates

### 3.1 Cargo workspace (root `Cargo.toml`)

| Member | bin | Responsibility |
|---|---|---|
| `crates/codepapr-core` | — (lib) | Domain implementation; no Tauri dependency, testable on its own |
| `crates/codepapr-server` | `codepapr-server` | RPC routing, transport, event broadcast, task queue |
| `crates/codepapr-cli` | `codepapr-cli` | CLI client (clap `name = "codepapr"`) |
| `packages/@codepapr/ui/src-tauri` | `codepapr` | Desktop client; GUI-only capabilities plus RPC proxies |

### 3.2 npm workspace

| Package | Responsibility |
|---|---|
| `@codepapr/types` | Shared types |
| `@codepapr/common` | Logging and common utilities |
| `@codepapr/core` | Agent / Session / cache partitions / ToolRegistry / BUILTIN_AGENTS / TodoList |
| `@codepapr/api` | Provider (DeepSeek / OpenAI / Claude) abstraction and request building |
| `@codepapr/editor` | Editor types and helpers |
| `@codepapr/ui` | Tauri desktop (React + Monaco), contains `src-tauri` |

TypeScript drives the agent loop and prompt assembly. The host executes tools for files, commands and symbols. Desktop-specific interactions return to the client.

## 4. Host protocol

### 4.1 Transport

Desktop connects over loopback TCP. The CLI starts a private stdio host by default and can attach over TCP. Both use `codepapr-core/src/host_rpc.rs` with one JSON-RPC object per line and named parameters. See `codepapr-server/src/main.rs`, `client.rs` and `output.rs` for connection handling and output queues.

### 4.2 Startup

- Set both `CODEPAPR_SERVER_URL` and `CODEPAPR_AUTH_TOKEN` to attach to a loopback host. The CLI also accepts `--server` and `--auth-token`. See [setup](SETUP.en.md) for manual startup and token files.
- By default desktop starts a private host. The explicit path in `CODEPAPR_SERVER_BIN` takes precedence. The app bundles the server as `codepapr-host` so that it can coexist with Cargo's `codepapr-server` executable for the CLI.
- The private host runs with `--port 0 --port-file <path> --auth-stdin --exit-on-stdin-close`. Desktop sends a fresh token line over stdin and keeps the pipe open. It reads the port from the file or stderr, authenticates and sends `initialize`.
- The host starts the Node agent on demand. Each client connection can reuse its own process across turns.

### 4.3 Requests and responses

An explicit `id` requires a reply, even when the ID is `null`. Omit it for notifications. The client matches replies by ID and removes pending entries on timeout, cancellation or disconnect. The server limits concurrency and bounds output by frame count and byte size, reserving capacity for cancellation and approval replies.

Desktop serializes reconnections to its private host. It automatically retries only requests known to be unsent. A write that lost its response may already have taken effect. Read the state before deciding to try again. An external host remains under its launcher's control.

### 4.4 Events

The `event` notification carries `{ event, payload }` to the Tauri event bus. Shared events such as workspace changes can be broadcast. Agent frames, permissions, MCP confirmations, foreground cancellation tokens and queue results belong to individual client connections. Random runtime and approval IDs prevent reuse after a restart. Desktop emits `agent-runtime://exit` for an active runtime when the host connection drops unexpectedly.

### 4.5 Shutdown

1. Closing the main window or quitting emits `codepapr:flush-settings`. The frontend pauses queued messages, drains pending form, settings, character, background activity, conversation and project saves, then emits `codepapr:flush-complete`. The desktop waits asynchronously for a matching response for up to five seconds. Users can retry after a save failure or timeout. After a successful save, the response flags unsaved edits, drafts, queued messages and submissions still waiting to enter chat history as `unsent`. The desktop asks before discarding them. Draft text and attachments stay out of the response.
2. Desktop closes the private host's stdin and gives it time to clean up subprocesses before resorting to termination. An external host stays running when the desktop exits.
3. A TCP disconnect cancels that client's foreground and queued commands. On stdin EOF a private stdio host releases interactive terminals and the agent while allowing ordinary piped requests to return results. The host cleans up language servers, background jobs, watchers and MCP connections at shutdown.

## 5. Responsibilities

| Module | Responsibilities |
|---|---|
| React and TypeScript | Interaction, workspace and conversation state, agent orchestration, tool responses and model configuration |
| Tauri client | Windows and events, RPC forwarding, browsers, speech, exports, App protocol and installation, legacy keyring migration |
| `codepapr-server` | Authentication, dispatch, connection lifecycle, job scheduling and event routing |
| `codepapr-core` | Files, Git, shell, language services, SQLite, settings vault, MCP, snapshots, Node processes and hosted tools |

Desktop uses `db/loadSettings` and `db/saveSettings`. The host handles Stronghold credentials via the shared `settings_vault` implementation. The compatibility method `secrets/import` writes only to in-memory storage. Papr App storage can call the core SQLite methods directly after checking permissions.

## 6. RPC surface

See `crates/codepapr-server/src/handler.rs` and its submodules for current method names. When adding a desktop command, check the parameter names in `commands.rs` and the registration in `main.rs` together.

| Method family | Purpose |
|---|---|
| `initialize`, `ping` | Capabilities and connectivity |
| `fs/`, `git/`, `snapshot/` | File access, search, version control and rollback |
| `shell/`, `task/` | Foreground commands, background services, interactive sessions and serial jobs |
| `agent/`, `mcp/`, `web/` | Agent lifecycle, external tools and web operations |
| `lsp/`, `symbols/` | Language servers and symbol analysis |
| `db/`, `secrets/import` | Application and project state, legacy secret import |

`task/enqueue` returns an integer ID that JavaScript can represent exactly. On the same connection, use `task/poll` to collect the completed result once, including Rust's `{ Ok: value }` or `{ Err: message }` wrapper. `task/cancel` discards the reply and cancels a pending job or active foreground command. A file read already in progress may finish in the background.

## 7. Data flow

### 7.1 One tool call

```
React component / agent loop
   │  invoke("read_text_file", { workspacePath, relativePath })
   ▼
src-tauri/src/commands.rs   #[tauri::command]
   │  host::call(app, "fs/readTextFile", params)
   ▼
host.rs → {"jsonrpc":"2.0","id":N,"method":"fs/readTextFile",...}\n
   ▼  TCP 127.0.0.1
codepapr-server  handler.rs → validate params →
   ▼
codepapr_core::workspace_fs::read::read_text_file(...)
   ▼  back as {"jsonrpc":"2.0","id":N,"result":...}
host_rpc.rs → pending[N].send(Ok(result)) → Tauri command returns → UI
```

### 7.2 One event

```
codepapr_core::workspace_fs::watcher
   │  sink.emit("workspace-files-changed", {})
   ▼
codepapr-server wraps it as a notification
   │  {"jsonrpc":"2.0","method":"event",
   │   "params":{"event":"workspace-files-changed","payload":{}}}\n
   ▼
host.rs connect_tcp → app.emit("workspace-files-changed", {})
   ▼
React listen("workspace-files-changed", ...)
```

Agent streaming uses the same channel: `agent/start` returns a `runtimeId`, and every subsequent frame is an `agent-runtime://frame` event. The desktop passes `resourceDir` in `agent/start` so the host can locate and launch `agent-runtime.mjs`.

## 8. Persistence and SQLite ownership

The host uses `codepapr-core::db` for SQLite. The table lists the three databases and the separate project memory file.

| Database | Path | Contents |
|---|---|---|
| App DB | `~/.codepapr/codepapr.sqlite` | Global UI settings, provider / model / sampling parameters, characters, recent workspaces |
| Project DB | `<workspace>/.CodePapr/project.sqlite` | Sessions and messages, project state, checkpoints, context surfaces, ProjectGraph cache |
| Project Memory | `<workspace>/.CodePapr/MEMORY.md` | Cross-session project memory (maintained by the memory curator; injected into Session Bootstrap every turn) |
| Papr App DB | `<appDir>/db.sqlite` | Key-value storage and inbox for a single .papr app |

Directory constants (`crates/codepapr-core/src/db/mod.rs`): `APP_DATA_DIR = ".codepapr"`, `APP_DB_FILE = "codepapr.sqlite"`, `PROJECT_STORAGE_DIR = ".CodePapr"`, `PROJECT_DB_FILE = "project.sqlite"`, `PAPR_APP_DB_FILE = "db.sqlite"`.

When the host creates the database, it imports legacy `state.json` or a session-bearing `project.json` in one transaction. If an earlier version created the schema but left only a snapshot, loading the session list completes that import only when the session table (including archives) and project metadata are both empty. Failed imports preserve the source file. Each legacy checkpoint follows its message ID to the original session.

The desktop queues saves per workspace. The host compares the loaded `history_revision` under the SQLite writer lock. Archiving, restoring and changing messages all advance that revision. A reset or undo commits the conversation, undo history and checkpoint cleanup together. Permanent deletion also checks creation time and archive status. A failed primary write leaves the compatibility snapshot intact. If another reader blocks database cleanup, the desktop reports that the data was saved and retries cleanup on the next save in the same workspace.

File restoration has a separate confirmation step. The preview includes a workspace state token, which is checked again before execution. An external program can still edit files after this check. Filesystem changes and SQLite commits cannot share one transaction. If a save fails, keep a copy of any needed messages and check the workspace files.

The desktop and CLI hosts use `shared::atomic_write::StagedFile` to create a sibling file named `.cp-<16 hex digits>.tmp`. The host locks it, writes and syncs its contents, then renames it. File listings, searches, checkpoints and bulk staging check both the name and the lock to recognize writes in progress. A branch switch updates only paths that differ between commits and checks the published contents again before rolling back a failed switch.

After a cancellation or failure, the host tries to clean up the temporary file it created. An abrupt exit releases the lock but can leave unsaved contents on disk. Users can also create files with this naming pattern. On restart CodePapr keeps these files visible and never deletes them by name alone. Review them before staging everything and move any drafts you need outside the project.

The v9 migration exports active, confirmed memories to `.CodePapr/MEMORY.md` and preserves existing files. When a complete export cannot be verified, recoverable records stay available for inspection. See [ADR-016](./adr/ADR-016-memory-v5-memory-md.md).

For pending conversation and settings saves at exit, see §4.5.

## 9. Subsystem ownership

| Subsystem | Process | Notes |
|---|---|---|
| Filesystem / watcher | Host | `fs/startWatcher` starts it; debounced changes emit `workspace-files-changed`. External-path access grants (grant / revoke / yolo) are host-side too |
| Shell | Host | Foreground execution, background jobs, and interactive sessions all live in `codepapr-core::shell`; sandbox options travel in a `sandbox` field |
| LSP | Host | `codepapr-core::lsp` starts one stdio server per language family and reuses it within a workspace; managed-install progress rides `codepapr://lsp-managed-status`; when unavailable it degrades to `lsp_fallback` / `symbol_provider` (tree-sitter) |
| MCP | Host | `mcp_host` manages stdio / SSE / Streamable HTTP connections; mutating tools emit `mcp-confirm-request` and are answered with `mcp/confirmResponse` |
| Agent runtime | Host | `agent_runtime` launches the Node `agent-runtime.mjs`; tools are implemented in `agent_runtime_tools` / `agent_runtime_lsp`; permission prompts surface as events and are answered with `agent/respondPermission` |
| Snapshot / rollback | Host | `snapshot` provides shadow-git snapshots, diffs, and restore plan / execute / undo |
| Web | Host | `web` provides multi-engine search aggregation, page fetch, and download |
| Task queue | Host | `task/enqueue`, `task/poll` and `task/cancel` serialize jobs per host and keep results per connection |
| Browser (headless / embedded) | Client | `browser/` (headless_chrome) and `embedded_browser/` (multi-WebView; WKWebView screenshots on macOS) |
| TTS | Client | `tts/`: GPT-SoVITS server child process, rodio playback, WebSocket batch synthesis, installer, fine-tuning |
| Credentials | Shared core | `settings_vault.rs` handles Stronghold credentials. Desktop `vault.rs` handles legacy keyring migration. |
| Papr App runtime | Client | `app_runtime*.rs` + `papr_runtime/`, see §10 |

## 10. Papr App marketplace and runtime

Full decision: [ADR-013](./adr/ADR-013-app-install-scope.md).

### 10.1 Registry and installation

- Official registry: `https://raw.githubusercontent.com/mmrqwe/codepapr-apps/main/registry.json` (`src/tools/marketAppApi.ts`);
- the frontend `src/tools/marketAppInstall.ts` downloads files one by one and calls the Tauri command `papr_install_app_files` to write them (`src-tauri/src/app_market_install.rs`);
- Installation can target a workspace or the global directory. Updates validate the staged manifest and entry point before stopping the affected backend and swapping directories. The installer preserves the database, its companion files and `data/`, and attempts rollback on a failed swap.

### 10.2 Locations and precedence

| Scope | Directory |
|---|---|
| `global` | `~/.codepapr/apps/<appId>/` |
| `workspace` | `<workspace>/.CodePapr/apps/<appId>/` |

`scan_workspace_apps` (`app_runtime_pt3.rs`) scans global into a map first, then lets the workspace scan **override the same `appId`**, and finally sorts by `appId`; each entry carries a `scope` field. Runtime resolution via `codepapr_core::db::resolve_app_dir` uses the same precedence (workspace manifest → global manifest → fallback path), so frontend, backend, and storage always agree on one directory.

A directory counts as an app only when its name passes `is_valid_app_id`, `manifest.json` parses, and the entry file (`manifest.entry`, default `index.html`) exists.

### 10.3 The `codepapr-app://` protocol

- One origin per app: `codepapr-app://<appId>/<file>` (the legacy form `codepapr-app://localhost/<appId>/<file>` still resolves);
- `__papr_sdk.js` is a reserved path serving the injected Papr SDK (`src-tauri/resources/papr-sdk.js`);
- `is_unservable_app_file` blocks `db.sqlite`, `db.sqlite-wal`, `db.sqlite-shm` and any `.sqlite` (case-insensitive, including nested paths);
- snapshot / export (`papr_snapshot_app` / `papr_export_app`) skip `node_modules`, `.versions`, `data`, and `db.sqlite*`.

### 10.4 Permissions and CSP

Two axes: local access (`PaprLocalAccess`) × network (`bool`), as a global default plus per-app overrides (`papr_get_app_settings` / `papr_set_app_settings`, persisted through `db/paprLoadPermissionSettings` / `db/paprSavePermissionSettings`). The manifest `permissions` array declares fine-grained strings (`storage:read`, `storage:write`, `http:get`, `fs:read`, `fs:write`, `agent:run:<agent>`) enforced by `permission::check_permission` at each command entry point.

`build_app_csp` (`app_runtime_pt3.rs`) derives the document CSP from those axes:

- network **off**: `connect-src 'self'` (plus the app own backend `http://localhost:<port>` / `http://127.0.0.1:<port>`), `form-action 'none'`, `img-src 'self' data: blob:`, and `script-src` does **not** allow `https:`;
- network **on**: adds `https: http: wss: ws:` to connect, `https:` to img, form-action, and script-src (CDN chart libraries);
- always: `default-src 'none'`, `worker-src 'self' blob:`, `frame-src 'self' blob:` (for `<a download>` and hidden download iframes).

### 10.5 Backed apps

A manifest may declare `command` / `args` / `port`. `app_runtime_pt2.rs` probes the port (`port_has_listener`, `check_port_available_detail`), finds the owning PID with `lsof` / `netstat`, and verifies the bind address is loopback; when the declared port is taken, `allocate_app_port` picks another.

## 11. Key source locations

### 11.1 Host and domain layer (Rust)

- `crates/codepapr-server/src/main.rs` — CLI args, TCP and stdio serve loops, port file, `listening on` log
- `crates/codepapr-server/src/handler.rs` and `handler/` route RPCs and validate parameters. `client.rs` tracks connection state.
- `crates/codepapr-server/src/tasks.rs` — serial task queue
- `crates/codepapr-core/src/host_rpc.rs` handles requests, replies and disconnects for both desktop and CLI.
- `crates/codepapr-core/src/events.rs` — `EventSink` / `FnEventSink` / `NoopEventSink`
- `crates/codepapr-core/src/workspace_fs/` — read/write, search, watcher (`watcher.rs`), project stats (`stats.rs`)
- `crates/codepapr-core/src/git_operations/` — git2 wrappers
- `crates/codepapr-core/src/shell/` — foreground/background/sessions and `sandbox`
- `crates/codepapr-core/src/lsp.rs`, `lsp_managed_tools.rs`, `lsp_fallback.rs` — LSP management, managed installs, built-in degradation
- `crates/codepapr-core/src/symbol_provider.rs` — tree-sitter symbols and project graph
- `crates/codepapr-core/src/db/mod.rs` — the three SQLite locations, `global_apps_dir()`, `resolve_app_dir()`
- `crates/codepapr-core/src/snapshot/` — shadow-git snapshots and rollback
- `crates/codepapr-core/src/mcp_host.rs`, `mcp_sse.rs` — MCP client and confirmation flow
- `crates/codepapr-core/src/web/` — search aggregation, fetch, download
- `crates/codepapr-core/src/agent_runtime.rs`, `agent_runtime_tools.rs`, `agent_runtime_lsp.rs` — Node sidecar and tool implementations
- `crates/codepapr-cli/src/main.rs`, `rpc_client.rs`, `commands/` — CLI entry and subcommands

### 11.2 Desktop client (Rust)

- `packages/@codepapr/ui/src-tauri/src/host.rs` — JSON-RPC client, sidecar spawn, event forwarding, `shutdown()`
- `.../src/main.rs` — Tauri builder, protocol registration, command registry, exit cleanup
- `.../src/commands.rs` — Tauri commands (mostly `host::call` proxies)
- `.../src/app_runtime.rs` with `app_runtime_pt1/pt2/pt3.rs` — `codepapr-app://` protocol, port probing, CSP, app scan
- `.../src/app_market_install.rs` — marketplace install / uninstall on disk
- `.../src/papr_runtime/` — `manifest.rs`, `permission.rs`, `app_context.rs`, `app_storage.rs`, `services.rs`, `sdk_inject.rs`, `protocol.rs`
- `.../src/vault.rs` migrates legacy OS keyring credentials.
- `.../src/browser/`, `embedded_browser/`, `tts/`, `file_export.rs`, `asset_scope.rs`, `character_card.rs`, `power.rs` — GUI-only capabilities
- `.../resources/papr-sdk.js` — the `window.papr` API injected into app frames

### 11.3 Frontend / TypeScript

- `packages/@codepapr/core/src/agent/Agent.ts` — tool loop and session execution entry
- `packages/@codepapr/core/src/agent/agentConfig.ts` — `BUILTIN_AGENTS`
- `packages/@codepapr/core/src/cache/` — three-zone cache
- `packages/@codepapr/api/src/request/RequestBuilder.ts` — request construction and validation
- `packages/@codepapr/ui/src/store/agentStore.ts` — desktop main orchestrator
- `packages/@codepapr/ui/src/tools/marketAppApi.ts`, `marketAppInstall.ts` — app marketplace
- `packages/@codepapr/ui/src/utils/marketAppTypes.ts` — `AppInstallScope`, `PaprAppListing`
- `packages/@codepapr/ui/src/papr/usePaprBridge.ts` — iframe ↔ main window IPC

### 11.4 Build scripts

- `packages/@codepapr/ui/scripts/prepare-host-server.mjs` builds `codepapr-server` and stages `codepapr-host-<target>`.
- `packages/@codepapr/ui/scripts/build-sidecar.mjs` — esbuild bundle for `agent-runtime.mjs`
- `packages/@codepapr/ui/scripts/tauri-cli.mjs` — pre-hooks for `dev` and `build`
- `scripts/run-desktop-workflow.mjs` — orchestrates `debug` / `release` / `publish` / `root-check-tauri`
- `packages/@codepapr/ui/src-tauri/tauri.conf.json` configures `externalBin` (codepapr-host) and `resources` (agent-runtime.mjs).

## 12. Further reading

| Topic | Location |
|---|---|
| Host / client split decision | `docs/adr/ADR-012-host-client-split.md` |
| App dual-scope decision | `docs/adr/ADR-013-app-install-scope.md` |
| Context layering / Surface / compaction transaction / render freeze / checkpoint v3 | `docs/adr/ADR-001` … `ADR-007`, `docs/web/context-architecture.en.html` |
| Project memory (dual zone → zero review → ledger → v5 MEMORY.md file + curator) | `docs/adr/ADR-008` … `ADR-011`, `ADR-014`, `ADR-016` |
| Installation, verification, release, troubleshooting | `docs/SETUP.en.md` |
| Day-to-day usage and tool inventory | `docs/USAGE.en.md`, `docs/web/tool-inventory.en.html` |
| Parameter reference | `packages/@codepapr/core/docs/CONFIGURATION.md` |
