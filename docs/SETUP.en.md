# Installation, verification and operations

See the [usage guide](USAGE.en.md) for everyday tasks and the [architecture guide](ARCHITECTURE.en.md) for processes and data flow. Run the commands below from the repository root.

## 1. Choose a startup command

Run `npm install` once, then choose the command that fits the task.

| Goal | Command | Result |
| --- | --- | --- |
| Work on the browser UI | `npm run dev` | Vite serves the sources at `http://localhost:24121` |
| Debug the native app | `npm run debug` | Starts Tauri, the desktop host and the development UI |
| Run an optimized local build | `npm run release` | Launches from Cargo's actual output directory and leaves `Release/` alone |
| Produce a desktop installer | `npm run publish` | Runs verification and stages the new installer in `Release/` |
| Produce a Lite installer | `npm run publish:lite` | Builds separately into `Release/` without the .NET SDK |

The browser dev server provides the UI only. Use `npm run debug` to exercise native file access, process management and desktop IPC.

## 2. Supported environments

### 2.1 Development requirements

- Node.js 20.19+ and npm 9+. The dev server, Vitest and standalone Agent sidecar builds can read internal package sources directly.
- `npm run build`, desktop development and the CLI require Rust and Cargo. The [root workspace manifest](../Cargo.toml) lists the four Rust crates.
- Playwright uses Chromium. Run `npm run test:e2e:ui:install` before the first browser test.

### 2.2 Desktop platforms

The repository provides Windows MSI and macOS DMG build workflows. Validate each installer on its target platform. The Windows native smoke test requires WebView2.

### 2.3 External dependencies

- Live model requests need a working model configuration. Browser interaction and screenshot tools need a detectable Chrome or Chromium installation.
- Optional VS Code tasks start debugging, optimized local runs and packaging. GPT-SoVITS speech synthesis needs Python 3.10+ and ffmpeg.
- Packaging the C# Roslyn analyzer requires .NET SDK 8 or later. Development builds can run the source with `dotnet run`.
- Desktop installers bundle Node.js and common language tools for TypeScript, HTML/CSS/JSON, YAML, Python, Shell, C#, Java, C/C++ and Rust. Missing resources may trigger managed downloads during development. Set `CODEPAPR_DISABLE_MANAGED_LSP_DOWNLOAD=1` to disable managed downloads at runtime.

Upstream licenses include Eclipse JDTLS (EPL-2.0), Eclipse Temurin JRE (GPL-2.0 with Classpath Exception), clangd (Apache-2.0 with LLVM exception) and rust-analyzer (MIT / Apache-2.0).

## 3. Installation and build

### 3.1 Standard installation

```bash
npm install
npm run build
```

The root build runs `build` in `@codepapr/ui`. It prepares three sets of outputs.

1. The UI's `prebuild` runs `npm run build:desktop-deps` to compile `types`, `common`, `core`, `api` and `editor` in order. The UI build then checks types.
2. `build:host-server` compiles Cargo's `codepapr-server`. It derives the target from the executable Cargo reports and stages `codepapr-host-<triple>` under `packages/@codepapr/ui/src-tauri/binaries/`. Windows adds `.exe`.
3. `build:sidecar` and `build:frontend` produce `packages/@codepapr/ui/dist-sidecar/agent-runtime.mjs` and `packages/@codepapr/ui/dist/` respectively.

The first build may fetch dependencies from npm and crates.io. Use the packaging commands in section 7 for installers.

### 3.2 Verify the installation

```bash
npm run verify
```

This covers lint, dependency audits, the build, workflow and workspace tests, and `check:tauri`. Section 5 describes the extended regression suite.

### 3.3 Build Rust components independently

```bash
cargo build --locked -p codepapr-server -p codepapr-cli
cargo test --locked -p codepapr-core
cargo run -p codepapr-cli -- ping
```

You can build the host, CLI and core library separately. Before the first `cargo check --workspace`, `npm run check:tauri` or `npm run test:rust`, run `npm run build` to prepare the host and Agent script required by the desktop crate.

## 4. Configuration and local runtime

### 4.1 Application settings

The host uses `codepapr-core::db` to read and write provider, model, system prompt, language and sampling settings in `~/.codepapr/codepapr.sqlite`. The desktop calls `db/loadSettings` and `db/saveSettings`. The host stores recognized API key fields separately in a Stronghold vault.

- Global .papr apps live in `~/.codepapr/apps/<appId>/`.
- Character reference audio and voice models live in `~/.codepapr/voices` and `~/.codepapr/gpt-sovits` respectively.

### 4.2 Project state

`<workspace>/.CodePapr` contains `project.sqlite`, project-level storage and skills. Legacy `state.json` and `project.json` are imported into SQLite on first open or save. Apps in `<workspace>/.CodePapr/apps/<appId>/` take precedence over global apps with the same ID.

### 4.3 Models and network access

Live desktop conversations, CLI `chat` / `run` and `npm run smoke:agent-tools` need a working model configuration. `smoke:runtime` and the Windows `smoke:desktop-native` test use a mock service on loopback. They need no provider keys and send no conversations to external models. Dependency installation, fetching build resources and `npm run audit` may still need network access.

### 4.4 Host, clients and Agent

| Component | Role |
| --- | --- |
| `codepapr-server` | Cargo's host executable. The CLI starts it over stdio by default |
| `codepapr-host` | The desktop copy of the same host. Tauri strips the target suffix from the staged `externalBin` while preserving Cargo's original `codepapr-server` |
| `agent-runtime.mjs` | Node.js Agent runtime bundled by esbuild. The desktop passes the resource directory to the host, which starts the script |
| `codepapr` / `codepapr-cli` | The Tauri desktop client and the standalone CLI |

The [desktop host client](../packages/@codepapr/ui/src-tauri/src/host.rs) connects to an external address when `CODEPAPR_SERVER_URL` is set. Otherwise, it manages a private host.

1. An explicit `CODEPAPR_SERVER_BIN` must point to a file. By default the client checks the application and resource directories for `codepapr-host`, then checks legacy `codepapr-server` locations, development `target/{debug,release}` directories and `PATH`.
2. The desktop launches the host with `--port 0 --port-file … --auth-stdin --exit-on-stdin-close` and supplies a temporary token over a pipe. Each attempt waits up to 15 seconds for the port file or a listener message on stderr, then authenticates and calls `initialize`.
3. If the private host disconnects, a subsequent call can trigger reconnection. Only a request confirmed as unsent is eligible for automatic retry. Users manage external hosts independently.

To debug a separate TCP host, run the following in terminal A with your workspace path.

```bash
cargo run -p codepapr-server -- --port 9090 --workspace /absolute/path/to/workspace
```

The host logs `auth token written to …` on stderr. Open a separate terminal B and replace the example path with the actual token file path. Keep the token out of the repository and command history.

```bash
export CODEPAPR_AUTH_TOKEN="$(cat '/path/from/stderr/server.auth')"
cargo run -p codepapr-cli -- --server 127.0.0.1:9090 server info
CODEPAPR_SERVER_URL=127.0.0.1:9090 npm run debug
```

For Windows PowerShell, use these commands in terminal B.

```powershell
$env:CODEPAPR_AUTH_TOKEN = (Get-Content -Raw -LiteralPath 'C:\path\from\stderr\server.auth').Trim()
$env:CODEPAPR_SERVER_URL = '127.0.0.1:9090'
npm run debug
```

When finished, close terminal B and press Ctrl+C in terminal A to stop the external host. With both `--server` and `CODEPAPR_SERVER_URL` unset, the CLI uses stdio.

## 5. Verification strategy

### 5.1 Command matrix

| Command | Coverage | Requirements |
| --- | --- | --- |
| `npm run test` | Vitest suites in each workspace | Installed npm dependencies |
| `npm run test:workflows` | Desktop build scripts, TypeScript output swaps, smoke test isolation and evaluation scripts | Uses temporary directories or mocks and leaves real release files alone |
| `npm run typecheck` | Builds internal dependencies, then checks workspace types | Installed npm dependencies |
| `npm run test:rust` | Rust workspace tests | Run `npm run build` first |
| `npm run smoke:runtime` | Builds the CLI, host and Agent, then runs `smoke:cli` and `harness:smoke` | Uses Git, real child processes and a local mock model |
| `npm run test:e2e:ui` | Playwright tests against the dev UI | Chromium, default `http://localhost:24120` |
| `npm run test:e2e:dist` | Playwright startup and onboarding tests against the production build | Run `npm run build` first, default `http://127.0.0.1:24122` |
| `npm run smoke:desktop-diagnostics` | Workbench diagnostics, file tree and code preview | Defaults to the UI package. Set `CODEPAPR_EXTERNAL_WORKSPACE` to select another project |
| `npm run smoke:desktop-native` | Native Windows startup, chat and recovery | Run `npm run build` first. Requires WebView2 |
| `npm run smoke:desktop-lite` | Native Windows Lite chat, file tools and recovery | Run `npm run publish:lite` first. Requires WebView2 |
| `npm run smoke:lsp-preview` | Hover, definition and symbols using real language servers | Needs language tools and may trigger downloads |
| `npm run smoke:agent-tools` | Tool selection and execution with a live model | Needs a model configuration, browser and desktop environment |

`npm run verify:ci` runs `lint`, `audit`, `build`, `test:workflows` and `test` in order. `npm run verify` adds `check:tauri`. `npm run verify:full` follows that with `test:rust`, `smoke:runtime`, both Playwright suites and `smoke:desktop-diagnostics`.

`npm run audit` fails by default when the registry is unreachable. For offline work, explicitly set `CODEPAPR_AUDIT_SKIP_ON_NETWORK_FAILURE=1` to skip these network errors and note the incomplete audit in your verification record.

### 5.2 Recommended regression sequence

Install Chromium before the first run. The extended suite includes the build.

```bash
npm run test:e2e:ui:install
npm run verify:full
```

Each Playwright configuration starts a separate server and refuses to reuse an existing process. If the port is busy, set `CODEPAPR_E2E_PORT` to an integer from 1 through 65535 for that command. The regular `npm run dev` server and Tauri debugging use port 24121 separately.

**Run the Windows native test separately.** You can skip the build below if `verify:full` just completed and the outputs are current.

```powershell
npm run build
npm run smoke:desktop-native
```

The test starts seven hidden WebView2 desktop processes in sequence. They share one isolated project. All model requests go to a local mock service.

| Launch | What the test checks |
| --- | --- |
| 1 | Onboarding, Unicode file I/O, host restart, file notifications and app updates |
| 2 | A message sent from the composer, tool use, the reply and a checkpoint |
| 3 | A locked file interrupts a restore after an earlier deletion. The conversation and a recovery point survive |
| 4 | Reopen after releasing the lock, review and recover the missing file, then check the recovery entry was consumed |
| 5 | Session recovery, a later disk edit, the preview and a reset of both files and messages |
| 6 | The `/undo` command, restored conversation and file contents |
| 7 | The consumed undo record, archive and restore, a second archive, canceling and confirming permanent deletion, then the session, checkpoints and compatibility snapshot |

### 5.3 Isolate a failure

- To check **CLI and host connectivity**, build `codepapr-server`, then run `cargo run -p codepapr-cli -- doctor` and `cargo run -p codepapr-cli -- ping`. The former can report on the environment even if the host is unreachable. Runtime smoke tests read `CARGO_TARGET_DIR` and `CARGO_BUILD_TARGET`. For paths specified only in Cargo configuration files, use `CODEPAPR_CLI_BIN` and `CODEPAPR_SERVER_BIN` to point the runtime smoke tests at specific binaries.
- For **live model tool checks**, `npm run smoke:agent-tools` covers file search, remote downloads, browser interaction, persistent shell sessions, project diagnostics and an absolute-path read with a line anchor. Run it separately and record the result.
- To check **language servers**, run `npm run smoke:lsp-preview`. It creates TypeScript, C#, Rust, Java, Python and C++ projects for hover, definition and `documentSymbol` checks. The C++ case needs a real `clangd`. For offline testing, prepare the tools first and set `CODEPAPR_DISABLE_MANAGED_LSP_DOWNLOAD=1`.

### 5.4 Desktop LSP checks

Code preview uses `lsp/*` RPCs to reach language servers managed by the host's `codepapr-core::lsp` module. A workspace can reuse a server for files in the same language family. After dependency or LSP bridge changes, run the following commands.

```bash
npm run build
npm run check:tauri
```

Workspace warmup sends only complete sample files to `lsp/batchSymbols`. Check that opening a workspace avoids bulk `lsp/openDocument` requests, linting, type checks and project diagnostics. Opening a file should show its contents first, then load symbols and diagnostics asynchronously.

Use `lsp/requestDocument` for temporary queries. Send `workspacePath`, a `document` containing `path`, `languageId` and `content`, plus `method` and `params`. For file diagnostics, pass the same workspace and document to `lsp/workspaceDiagnostics`. Omitting the document limits the summary to editor documents open on that connection in that workspace.

Keep unsaved changes in an editor while querying the project graph and testing a cross-file rename. Verify that the editor still has its contents and a version conflict prevents every write. With a stalled analyzer, cancel diagnostics after a write and confirm the saved edits still have undo records. Check the affected languages below.

| Language | What to check |
| --- | --- |
| TypeScript / JavaScript, HTML / CSS, JSON, YAML, Python, Shell | Check bundled Node.js and language servers, then local Node.js and the managed cache if resources are missing |
| C# | Check `csharp-ls`, the Roslyn analyzer or `omnisharp` and test navigation across files and `ProjectReference` boundaries |
| Java, C/C++, Rust | Check bundled and cached copies of `jdtls`, `clangd` and `rust-analyzer` |
| Go, SQL, Markdown | Check `gopls`, `sqls` and `marksman` |
| Swift | Check for `sourcekit-lsp` in the macOS Xcode toolchain |

If a language server is unavailable, check for built-in symbol support or a preview message identifying the missing server.

## 6. Daily development

### 6.1 Desktop debugging

`npm run debug` starts Tauri development mode. The wrapper prepares a debug host, then `beforeDevCommand` builds the Agent sidecar and starts Vite. `npm run release:dev` uses optimized Rust code with the same dev UI. The VS Code workspace also provides `CodePapr: Debug`, `CodePapr: Release` and `CodePapr: Publish` tasks.

The [desktop workflow](../scripts/run-desktop-workflow.mjs) checks key npm packages and runs `npm install` if dependencies are missing or out of sync with the lockfile. It uses the active Rust toolchain when available. If no toolchain is pinned, it can use rustup to select or install stable for the current workflow. If a pinned toolchain fails, check `RUSTUP_TOOLCHAIN`, the project's toolchain files, `CARGO_HOME` and `PATH`.

Optimized runs and packaging also check the .NET SDK. On Windows and macOS the workflow can attempt to install missing tools. Initial setup may need access to Rust, .NET and language tooling download sites.

### 6.2 Refresh after source changes

| Change | What to do |
| --- | --- |
| Shared TypeScript packages or browser UI | The Vite dev server and Vitest read sources directly. Rebuild for production or consumers that use `dist` |
| Agent runtime | Run `npm run build:sidecar -w @codepapr/ui` and restart the runtime, or restart `npm run debug` |
| Rust core or host | Restart `npm run debug` to rebuild, stage and launch the host. Restart a manually launched external host separately |
| Production UI or native smoke test | Run `npm run build` again before testing |

### 6.3 Optimized local runs

`npm run release` uses Tauri's `beforeBuildCommand` to build shared packages, check types and build the Agent and frontend. The wrapper prepares the host for the selected profile and target before invoking Tauri. The nested build validates the staged file and stops if another build has replaced it.

Local runs use `--no-bundle` on Windows and `--bundles app` on macOS. The wrapper launches the new application from the location reported by Cargo, including custom `CARGO_TARGET_DIR` locations. It leaves `Release/` untouched. For cross-target builds, use packaging commands and run the output on the target system.

Roslyn output goes to `packages/@codepapr/ui/generated/lsp-tools`. .NET intermediates go to `packages/@codepapr/ui/src-tauri/target/csharp-analyzer-dotnet`. Keep generated files and `bin/obj` directories out of version control.

## 7. Release operations

### 7.1 Pre-release checks

`npm run release:prep` runs `npm run verify` followed by the [release readiness check](../scripts/release-readiness.mjs) for package versions, required scripts and key files.

### 7.2 npm package dry run

`npm run publish:dry-run` starts with `release:prep` and then runs `npm pack --dry-run --json` only for public workspace packages. All six workspaces are currently private, so the package list can be empty. Use the next section to build a desktop installer.

### 7.3 Build desktop installers

**Lite** builds with `npm run publish:lite` from the repository root. It needs Node.js, Rust and the platform build tools. It builds a separate host and desktop executable, type-checks and generates `dist-lite`, skipping the Node agent, .NET and language tool preparation. On Windows, choose either the EXE or MSI named `CodePapr-Lite` in `Release/`. Setup downloads WebView2 if missing. Install WebView2 first for offline machines.

Lite runs the agent in a Web Worker and retains chat, file operations, search, syntax highlighting, the terminal, Git, project history and a text-based project graph. It neither bundles nor downloads language servers, Tree-sitter, compilers or language runtimes. Supply any tools required by project commands and external MCP servers separately. Both editions have distinct installation identities and share user settings and project data. Avoid editing one conversation in both at once. Set `CODEPAPR_LITE=1` and run `npm run test:e2e:dist` to verify the production Lite frontend.

**Full desktop builds** use the following command.

```bash
npm run publish
```

The [Windows script](../publish-codepapr.cmd) and [macOS script](../publish-codepapr.command) both call this command and open `Release/` on success. `npm run publish` runs `verify` through `release:desktop` before invoking Tauri. After separate verification, use `npm run build:desktop` to build directly.

- The default output is a Windows `.msi` or macOS `.dmg`. Installers include `codepapr-host`, `agent-runtime.mjs`, Node.js and language tools. Explicitly selecting `--bundles app` can produce a complete `.app`. Copying just the desktop executable leaves the host and resources behind.
- The script stages new installers from the current build, replacing matching names while preserving other versions and unrelated files. A failed swap triggers a rollback attempt. With `--no-bundle` the output stays in Cargo's directory.
- On **macOS**, default local packaging builds the app and creates a DMG in a temporary directory. Finder arranges a 660 × 400 window with CodePapr on the left and Applications on the right. If Finder is unavailable or exceeds 25 seconds, the script uses a saved layout. It mounts the final image read-only to check the app, shortcut, `.DS_Store` and icon. For explicit native Tauri DMG builds, only conflicting images for the current build are moved aside, with restoration attempted on failure.
- The **Windows MSI** includes language tools. The default installation downloads WebView2 when needed. For offline installation, pass the [Windows offline configuration](../packages/@codepapr/ui/src-tauri/tauri.windows-offline.conf.json) to Tauri's `--config` flag to include the WebView2 installer. The build machine still needs the corresponding resources.

`npm run audit` checks the workspace lockfile and the one in `packages/@codepapr/ui/lsp-node`. The installer uses the latter to install Node language tools and includes Node.js 22.24.0. Running `npm run prebuild:lsp -w @codepapr/ui` separately requires the system `tar` to unpack verified archives.

### 7.4 Manual acceptance

Check documentation links and versions. Install the new package on the target system and verify first launch, model settings and session recovery. Record results for `verify:full`, platform-specific checks and tests that use external services, including any skipped tests.

## 8. Continuous integration

`verify:ci` is an npm script you can run locally. For Rust, subprocess and browser coverage, install Chromium and run `npm run verify:full`. Run Windows native acceptance and live model tool tests separately.

## 9. Operational notes

### 9.1 Synced folders

OneDrive and similar tools can alter links in `node_modules/.bin`. Repository scripts prefer [run-module-bin.mjs](../scripts/run-module-bin.mjs) to invoke Node CLIs.

### 9.2 Browser environment

Playwright tests use Chromium. Live browser interaction and screenshot tools also need a locally detectable Chrome or Chromium-compatible browser.

### 9.3 Live model smoke tests

`npm run smoke:agent-tools` contacts a live model and external resources. Start routine automated regression checks with `npm run smoke:runtime`.

### 9.4 Host shutdown and cleanup

On normal exit the desktop closes the private host's stdin pipe and waits up to five seconds before attempting to terminate and reap the child. When the pipe closes, the host cleans up the Agent, LSP servers, shell sessions, background tasks, file watcher and MCP connections. Unexpected desktop exit also closes the pipe. External hosts attached via `CODEPAPR_SERVER_URL` stay running until their owner stops them.

## 10. Troubleshooting

### 10.1 Dependency errors and locked files

- If scripts fail after installation, check the Node.js version, workspace dependencies and `.bin` links in synced directories.
- TypeScript builds briefly retry `EPERM`, `EBUSY` and `EACCES` errors. If the lock persists, close watchers using `dist` and check directory permissions. If automatic restoration also fails, recover the previous output from the reported `.tmp-tsc-*-previous` location.
- If Windows reports that `codepapr.exe` is in use, save your work and close that instance or set `CARGO_TARGET_DIR` to another absolute path.

### 10.2 Source changes are missing

Check the entry point in section 6.2. Production previews use `dist`, the Agent uses the bundled `agent-runtime.mjs` and the running host needs a restart.

### 10.3 Rust checks or desktop startup fail

Check `cargo -V`, `rustc -vV` and the toolchain selection. On a fresh checkout, run `npm run build` before checking Tauri. For optimized builds, verify that `dotnet --version` reports SDK 8 or later.

### 10.4 The desktop cannot connect to the host

Check the file selected by `CODEPAPR_SERVER_BIN`, or run `npm run build:host-server -w @codepapr/ui -- --debug` to stage a new debug host and then `npm run debug`. For an external host, check the listening address and `CODEPAPR_AUTH_TOKEN`. If the private host fails to bind a port, inspect stderr around `[codepapr-server] listening on …`. The temporary port file is removed after port discovery.

### 10.5 Agent tool smoke tests fail

Check the model configuration, credentials and browser availability. Then use `npm run smoke:runtime` to isolate host, tool and session behavior with a local mock service.
