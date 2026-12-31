# 安装、验证与运维

日常操作见[使用指南](USAGE.md)，进程和数据流见[架构说明](ARCHITECTURE.md)。本文命令从仓库根目录执行。

## 1. 选择启动方式

首次使用先运行 `npm install`，再按任务选择命令。

| 目标 | 命令 | 结果 |
| --- | --- | --- |
| 在浏览器调试界面 | `npm run dev` | Vite 在 `http://localhost:24121` 加载源码 |
| 调试原生桌面端 | `npm run debug` | 启动 Tauri、桌面宿主和开发页面 |
| 在本机运行优化版本 | `npm run release` | 从 Cargo 的实际输出目录启动，保留现有 `Release/` |
| 生成桌面安装包 | `npm run publish` | 先验证，再把新安装包同步到 `Release/` |
| 生成 Lite 安装包 | `npm run publish:lite` | 独立编译并打包到 `Release/`，无需 .NET SDK |

浏览器开发服务器只提供页面。需要验证原生文件访问、进程控制或桌面 IPC 时，请运行 `npm run debug`。

## 2. 支持环境

### 2.1 开发机要求

- Node.js 20.19+ 和 npm 9+。页面开发、Vitest、独立构建 Agent sidecar 都可以直接读取内部包源码。
- `npm run build`、桌面开发和 CLI 需要 Rust 工具链和 Cargo。四个 Rust crate 见[根工作区配置](../Cargo.toml)。
- Playwright 使用 Chromium。首次运行端到端测试前执行 `npm run test:e2e:ui:install`。

### 2.2 桌面平台

仓库提供 Windows MSI 和 macOS DMG 的构建流程。请在目标系统验收对应安装包。Windows 原生烟测需要 WebView2。

### 2.3 外部依赖

- 真实模型调用需要可用的模型配置。浏览器交互和截图工具需要能检测到的 Chrome 或 Chromium。
- 可选的 VS Code 任务可启动调试、优化运行和发布流程。GPT-SoVITS 语音合成需要 Python 3.10+ 和 ffmpeg。
- 打包 C# Roslyn 分析器需要 .NET SDK 8 或更高版本。开发态可以通过 `dotnet run` 运行源码。
- 桌面安装包包含 Node.js 和常用语言工具，例如 TypeScript、HTML/CSS/JSON、YAML、Python、Shell、C#、Java、C/C++ 和 Rust 的语言服务器。开发态缺少资源时可能触发托管下载。可设置 `CODEPAPR_DISABLE_MANAGED_LSP_DOWNLOAD=1` 禁用运行时托管下载。

托管工具的上游许可证包括 Eclipse JDTLS（EPL-2.0）、Eclipse Temurin JRE（GPL-2.0 with Classpath Exception）、clangd（Apache-2.0 with LLVM exception）和 rust-analyzer（MIT / Apache-2.0）。

## 3. 安装与构建

### 3.1 标准安装

```bash
npm install
npm run build
```

根构建调用 `@codepapr/ui` 的 `build`。它会准备三类产物。

1. UI 的 `prebuild` 运行 `npm run build:desktop-deps`，按顺序编译 `types`、`common`、`core`、`api`、`editor`，随后检查 UI 类型。
2. `build:host-server` 编译 Cargo 的 `codepapr-server`，根据 Cargo 返回的可执行文件位置识别目标平台，在 `packages/@codepapr/ui/src-tauri/binaries/` 暂存 `codepapr-host-<triple>`。Windows 文件带 `.exe`。
3. `build:sidecar` 和 `build:frontend` 分别生成 `packages/@codepapr/ui/dist-sidecar/agent-runtime.mjs` 和 `packages/@codepapr/ui/dist/`。

首次构建可能从 npm 和 crates.io 下载依赖。安装包由第 7 节的发布命令生成。

### 3.2 安装验收

```bash
npm run verify
```

这条命令覆盖静态检查、依赖审计、构建、脚本测试、工作区测试和 `check:tauri`。更完整的回归流程见第 5 节。

### 3.3 独立构建 Rust 组件

```bash
cargo build --locked -p codepapr-server -p codepapr-cli
cargo test --locked -p codepapr-core
cargo run -p codepapr-cli -- ping
```

单独开发宿主、CLI 或核心库时，可以只编译相应 crate。`cargo check --workspace`、`npm run check:tauri` 和 `npm run test:rust` 会涉及桌面端，首次运行前请先用 `npm run build` 准备 Tauri 所需的宿主和 Agent 脚本。

## 4. 配置与本地运行

### 4.1 应用级配置

宿主通过 `codepapr-core::db` 读写 `~/.codepapr/codepapr.sqlite` 中的服务商、模型、系统提示词、语言和采样参数。桌面端通过 `db/loadSettings` 与 `db/saveSettings` 访问。宿主将识别出的 API 密钥字段单独存入 Stronghold 保险库。

- 全局 .papr 插件位于 `~/.codepapr/apps/<appId>/`。
- 角色参考音频和语音模型分别位于 `~/.codepapr/voices` 和 `~/.codepapr/gpt-sovits`。

### 4.2 项目级状态

`<workspace>/.CodePapr` 包含 `project.sqlite`、项目级存储和技能。旧版 `state.json` 与 `project.json` 会在首次打开或保存时导入 SQLite。工作区插件位于 `<workspace>/.CodePapr/apps/<appId>/`，与全局插件同名时优先使用工作区版本。

### 4.3 模型和网络

真实桌面对话、CLI 的 `chat` / `run` 和 `npm run smoke:agent-tools` 需要有效的模型配置。`smoke:runtime` 与 Windows 的 `smoke:desktop-native` 使用回环地址上的模拟服务，无需供应商密钥，也不会把对话发送到外部模型。安装依赖、下载构建资源和 `npm run audit` 仍可能联网。

### 4.4 宿主、客户端和 Agent

| 组件 | 用途 |
| --- | --- |
| `codepapr-server` | Cargo 编译的宿主程序。CLI 默认拉起它，并通过标准输入输出通信 |
| `codepapr-host` | 同一宿主的桌面副本。Tauri 根据 `externalBin` 去掉暂存文件名中的目标后缀，保留 Cargo 的原始 `codepapr-server` |
| `agent-runtime.mjs` | esbuild 生成的 Node.js Agent 运行时。桌面将资源目录传给宿主，宿主负责启动该脚本 |
| `codepapr` / `codepapr-cli` | Tauri 桌面客户端与独立命令行客户端 |

[桌面宿主连接代码](../packages/@codepapr/ui/src-tauri/src/host.rs)优先连接 `CODEPAPR_SERVER_URL` 指定的外部服务。未指定地址时，桌面自行管理宿主。

1. 如果设置了 `CODEPAPR_SERVER_BIN`，它必须指向有效文件。否则先在应用和资源目录查找 `codepapr-host`，再兼容查找 `codepapr-server`、开发目录下的 `target/{debug,release}` 和 `PATH`。
2. 桌面用 `--port 0 --port-file … --auth-stdin --exit-on-stdin-close` 启动宿主，通过管道传递临时令牌。每次启动最多等待 15 秒，从端口文件或标准错误日志读取绑定端口，随后认证并发送 `initialize`。
3. 自管宿主断开时，后续调用可触发重连。只有确认尚未发送的请求才可自动重试。外部服务由启动它的用户维护。

要单独调试 TCP 宿主，在终端 A 运行以下命令，按需替换工作区路径。

```bash
cargo run -p codepapr-server -- --port 9090 --workspace /absolute/path/to/workspace
```

宿主会在标准错误中输出 `auth token written to …`。在单独的终端 B 读取该文件，把示例路径替换为实际路径。令牌只用于本次调试，避免将它写入仓库或命令历史。

```bash
export CODEPAPR_AUTH_TOKEN="$(cat '/path/from/stderr/server.auth')"
cargo run -p codepapr-cli -- --server 127.0.0.1:9090 server info
CODEPAPR_SERVER_URL=127.0.0.1:9090 npm run debug
```

在 Windows PowerShell 中，终端 B 可改用以下命令。

```powershell
$env:CODEPAPR_AUTH_TOKEN = (Get-Content -Raw -LiteralPath 'C:\path\from\stderr\server.auth').Trim()
$env:CODEPAPR_SERVER_URL = '127.0.0.1:9090'
npm run debug
```

调试结束后关闭终端 B，在终端 A 用 Ctrl+C 停止外部宿主。CLI 在没有 `--server` 和 `CODEPAPR_SERVER_URL` 时使用标准输入输出模式。

## 5. 验证策略

### 5.1 命令矩阵

| 命令 | 覆盖范围 | 运行条件 |
| --- | --- | --- |
| `npm run test` | 各工作区的 Vitest 测试 | 安装 npm 依赖 |
| `npm run test:workflows` | 桌面构建脚本、TypeScript 输出切换、烟测环境和评估脚本 | 在临时目录或模拟环境里验证，保留真实发布目录 |
| `npm run typecheck` | 先构建内部依赖，再检查各工作区类型 | 安装 npm 依赖 |
| `npm run test:rust` | Rust 工作区测试 | 先运行 `npm run build` |
| `npm run smoke:runtime` | 编译 CLI 和宿主，打包 Agent，依次运行 `smoke:cli` 和 `harness:smoke` | 使用 Git、真实子进程和本地模拟模型 |
| `npm run test:e2e:ui` | Playwright 运行开发页面的 UI 用例 | Chromium，默认 `http://localhost:24120` |
| `npm run test:e2e:dist` | Playwright 对生产构建执行启动和首次引导测试 | 先运行 `npm run build`，默认 `http://127.0.0.1:24122` |
| `npm run smoke:desktop-diagnostics` | 工作台诊断、文件树和代码预览 | 默认使用仓库的 UI 包，可通过 `CODEPAPR_EXTERNAL_WORKSPACE` 指定项目 |
| `npm run smoke:desktop-native` | Windows 原生桌面启动、聊天和恢复 | 先运行 `npm run build`，需要 WebView2 |
| `npm run smoke:desktop-lite` | Windows Lite 原生对话、文件工具和恢复 | 先运行 `npm run publish:lite`，需要 WebView2 |
| `npm run smoke:lsp-preview` | 真实语言服务的悬停、定义和符号 | 需要对应的语言工具，可能触发下载 |
| `npm run smoke:agent-tools` | 真实模型选取与执行工具 | 需要模型配置、浏览器和桌面运行环境 |

`npm run verify:ci` 依次执行 `lint`、`audit`、`build`、`test:workflows` 和 `test`。`npm run verify` 追加 `check:tauri`。`npm run verify:full` 接着运行 `test:rust`、`smoke:runtime`、两组 Playwright 测试和 `smoke:desktop-diagnostics`。

`npm run audit` 在注册表不可达时默认失败。离线环境可显式设置 `CODEPAPR_AUDIT_SKIP_ON_NETWORK_FAILURE=1` 跳过此类网络错误，并在验收记录中注明审计未完成。

### 5.2 推荐回归顺序

首次安装 Chromium 后，可以直接执行完整回归。`verify:full` 已含构建步骤。

```bash
npm run test:e2e:ui:install
npm run verify:full
```

两套 Playwright 配置各自启动服务，均不复用已有进程。端口冲突时，可在对应命令的环境中设置 `CODEPAPR_E2E_PORT`，取值为 1 到 65535 的整数。平时的 `npm run dev` 和 Tauri 调试页面使用独立的 24121 端口。

**Windows 原生验收单独运行。** 如果刚运行过 `verify:full` 且产物仍是最新的，可以省略下面的构建步骤。

```powershell
npm run build
npm run smoke:desktop-native
```

测试在隔离目录中启动七次隐藏的 WebView2。每次都使用独立的桌面进程，共用同一份临时项目。模型请求只访问本机模拟服务。

| 启动 | 验证内容 |
| --- | --- |
| 1 | 首次引导、中文文件读写、宿主重启、文件通知和应用更新 |
| 2 | 从输入框发起对话，调用工具，检查回复与回退点 |
| 3 | 模拟另一个进程占用文件，检查恢复中断后对话保持原样、已完成的删除有备份 |
| 4 | 解锁后重新打开应用，预览并恢复操作前的文件，核对恢复记录已消费 |
| 5 | 重新打开会话，修改文件，预览并执行文件和对话重置 |
| 6 | 输入 `/undo`，核对恢复的对话和磁盘内容 |
| 7 | 检查撤销记录已消费，归档、恢复、再次归档，然后分别取消和确认永久删除。核对会话、回退点和兼容副本 |

### 5.3 定位失败的环节

- 检查 CLI 与宿主的连接时，先编译 `codepapr-server`，再执行 `cargo run -p codepapr-cli -- doctor` 和 `cargo run -p codepapr-cli -- ping`。前者可在连接失败时输出环境信息。运行时烟测读取 `CARGO_TARGET_DIR` 和 `CARGO_BUILD_TARGET`。如果只在 Cargo 配置文件里指定了目标路径，可设置 `CODEPAPR_CLI_BIN` 和 `CODEPAPR_SERVER_BIN` 指向实际的可执行文件。
- 验证模型能否正确调用工具时，`npm run smoke:agent-tools` 会执行文件搜索、远程下载、网页交互、持续 shell 会话，以及项目诊断和带绝对路径行号的文件读取。请单独运行并记录结果。
- 检查**语言服务**时，运行 `npm run smoke:lsp-preview` 创建 TypeScript、C#、Rust、Java、Python、C++ 示例项目，验证悬停、定义跳转和 `documentSymbol`。C++ 用例需要真实的 `clangd`。离线验证前需备好工具并设置 `CODEPAPR_DISABLE_MANAGED_LSP_DOWNLOAD=1`。

### 5.4 桌面端 LSP 检查

代码预览通过 `lsp/*` RPC 访问由宿主 `codepapr-core::lsp` 管理的语言服务。同一工作区中，同一语言族可复用服务进程。更改依赖或 LSP 桥接后运行以下命令。

```bash
npm run build
npm run check:tauri
```

打开工作区时，预热只向 `lsp/batchSymbols` 提交完整样本，避免批量触发 `lsp/openDocument`、lint、类型检查或项目诊断。打开单个文件时，预览应先展示内容，再异步加载符号和诊断。

临时查询走 `lsp/requestDocument`，传入 `workspacePath`、`document`（含 `path`、`languageId`、`content`）、`method` 和 `params`。`lsp/workspaceDiagnostics` 传同样的工作区和文档即可查询文件，省略文档时只汇总当前连接在该项目中已打开的编辑器文档。

回归时可在编辑器中保留未保存内容，同时触发项目图查询和跨文件重命名。确认查询结束后编辑器内容仍可用，版本冲突时没有文件被写入。再模拟语言服务不响应，确认取消写后诊断时已写入的文件仍有撤销记录。按涉及的语言核对以下服务。

| 语言 | 检查内容 |
| --- | --- |
| TypeScript / JavaScript、HTML / CSS、JSON、YAML、Python、Shell | 打包的 Node.js 和语言服务是否可用，缺少资源时检查本机 Node.js 与托管缓存 |
| C# | 检查 `csharp-ls`、Roslyn 分析器或 `omnisharp`，验证跨文件和跨 `ProjectReference` 跳转 |
| Java、C/C++、Rust | 检查 `jdtls`、`clangd`、`rust-analyzer` 的打包资源和托管缓存 |
| Go、SQL、Markdown | 检查 `gopls`、`sqls` 和 `marksman` |
| Swift | 检查 macOS 的 Xcode 工具链是否提供 `sourcekit-lsp` |

语言服务不可用时，检查内建符号功能是否接手，或预览是否提示缺少哪个服务。

## 6. 日常开发

### 6.1 桌面端调试

`npm run debug` 启动 Tauri 开发模式。桌面启动脚本先准备 debug 宿主，再由 `beforeDevCommand` 构建 Agent sidecar、启动 Vite。`npm run release:dev` 使用优化过的 Rust 代码和同一套开发页面。VS Code 工作区也提供 `CodePapr: Debug`、`CodePapr: Release` 和 `CodePapr: Publish` 任务。

[桌面工作流](../scripts/run-desktop-workflow.mjs)会检查关键 npm 依赖。版本与锁文件不一致或依赖缺失时，脚本会运行 `npm install`。脚本优先沿用可用的 Rust 工具链。未固定工具链时，它可通过 rustup 为当前工作流选择或安装 stable。显式指定的工具链不可用时，请检查 `RUSTUP_TOOLCHAIN`、项目工具链文件、`CARGO_HOME` 和 `PATH`。

优化运行和打包还会检查 .NET SDK。在 Windows 和 macOS 上，工作流可尝试安装缺失的工具链。首次准备可能需要访问 Rust、.NET 和语言工具下载源。

### 6.2 修改源码后如何刷新

| 改动 | 操作 |
| --- | --- |
| 共享 TypeScript 包、浏览器 UI | Vite 开发服务器和 Vitest 直接读取源码。生产构建或依赖 `dist` 的调用方需要重新构建 |
| Agent 运行时 | 执行 `npm run build:sidecar -w @codepapr/ui` 并重启运行时，或重新运行 `npm run debug` |
| Rust 核心库或宿主 | 重启 `npm run debug`，让桌面端重新编译、暂存并启动宿主。手动启动的外部宿主也需单独重启 |
| 生产页面或原生烟测 | 重新运行 `npm run build` 后再测试 |

### 6.3 本机优化运行

`npm run release` 通过 Tauri 的 `beforeBuildCommand` 运行 UI 构建。它包含共享包、类型检查、Agent 和前端构建。Tauri 启动前已按当前 profile 和目标平台准备宿主，内层脚本会核对已暂存的文件。若另一个构建替换了它，本次构建会停止。

Windows 本机运行使用 `--no-bundle`，macOS 使用 `--bundles app`。脚本从 Cargo 报告的输出位置启动刚构建的程序，支持自定义 `CARGO_TARGET_DIR`。本机运行不会向 `Release/` 复制文件。跨目标构建请使用打包命令，在目标平台运行。

Roslyn 成品位于 `packages/@codepapr/ui/generated/lsp-tools`，.NET 中间文件位于 `packages/@codepapr/ui/src-tauri/target/csharp-analyzer-dotnet`。请勿提交这些生成文件及 `bin/obj` 目录。

## 7. 发布运维

### 7.1 发布前检查

`npm run release:prep` 依次执行 `npm run verify` 和[发布准备检查](../scripts/release-readiness.mjs)，核对包版本、必需脚本和关键文件。

### 7.2 npm 包预检

`npm run publish:dry-run` 先执行 `release:prep`，随后只对公开的工作区包执行 `npm pack --dry-run --json`。当前六个包均为 private，打包列表可以为空。验证桌面安装包请使用下一节的命令。

### 7.3 构建桌面安装包

**Lite** 可直接在仓库根目录运行 `npm run publish:lite`。构建机需要 Node.js、Rust 和平台构建工具。该命令单独编译 Lite 宿主和桌面端，检查类型并生成 `dist-lite`，跳过 Node Agent、.NET 和语言工具的准备步骤。Windows 的 `Release/` 目录中会生成 `CodePapr-Lite` 的 EXE 和 MSI，任选其一。缺少 WebView2 时，安装程序将联网下载。离线使用请提前安装 WebView2。

Lite 通过 Web Worker 运行 Agent，保留对话、文件操作、搜索、语法高亮、终端、Git、项目历史和基于文本的项目图谱。它不包含语言服务器、Tree-sitter、编译器或语言运行库，也不会按需下载这些组件。项目构建命令、外部 MCP 服务等仍需用户自行提供对应工具。两版有独立的安装标识，共用用户配置和项目数据，请避免同时修改同一会话。设置 `CODEPAPR_LITE=1` 后运行 `npm run test:e2e:dist` 可验证 Lite 的生产前端。

**完整版** 使用以下命令。

```bash
npm run publish
```

Windows 的 [publish-codepapr.cmd](../publish-codepapr.cmd) 和 macOS 的 [publish-codepapr.command](../publish-codepapr.command) 都调用上述命令，并在成功后打开 `Release/`。`npm run publish` 通过 `release:desktop` 先执行 `verify` 再调用 Tauri。已经完成独立验证时，可用 `npm run build:desktop` 直接构建。

- 默认生成 Windows `.msi` 或 macOS `.dmg`。安装包包含 `codepapr-host`、`agent-runtime.mjs`、Node.js 和语言工具。显式选择 `--bundles app` 时可以输出完整的 `.app`。单独复制桌面可执行文件会缺少相邻的宿主和资源。
- 脚本只向 `Release/` 同步本次新生成的安装包，替换同名产物，保留其他版本和无关文件。替换失败时尝试回滚。手动使用 `--no-bundle` 时，输出留在 Cargo 目录。
- 在 **macOS** 上，默认本机打包流程先生成应用，再在临时目录创建 DMG。Finder 设置 660 × 400 的窗口布局，左边是 CodePapr，右边是 Applications。Finder 不可用或超过 25 秒时采用预存布局。脚本只读挂载成品，检查应用、快捷方式、`.DS_Store` 和图标。显式使用 Tauri 原生 DMG 构建时，脚本只暂存与本次构建同名的冲突镜像，失败时尝试恢复。
- **Windows MSI** 包含语言工具。默认安装流程在缺少 WebView2 时下载运行时。离线安装可通过 Tauri 的 `--config` 指定 [Windows 离线配置](../packages/@codepapr/ui/src-tauri/tauri.windows-offline.conf.json)，将 WebView2 安装程序纳入安装包。构建机仍需准备相应资源。

`npm run audit` 检查工作区和 `packages/@codepapr/ui/lsp-node` 的锁文件。安装包使用后者安装 Node 语言工具，并附带 Node.js 22.24.0。单独执行 `npm run prebuild:lsp -w @codepapr/ui` 时需用系统的 `tar` 解压经过校验的归档。

### 7.4 发布前人工验收

检查文档链接和版本号，在目标系统安装本次产物，确认首次启动、模型配置与会话恢复。记录 `verify:full`、平台专用烟测以及需要外部服务的测试结果，标明未运行的项目。

## 8. 持续集成

仓库内的 `verify:ci` 是可在本地执行的 npm 脚本。需要覆盖 Rust、真实子进程与浏览器回归时，先安装 Chromium，再运行 `npm run verify:full`。Windows 原生验收和真实模型工具测试分别运行。

## 9. 运维注意事项

### 9.1 同步目录

OneDrive 等同步工具可能改变 `node_modules/.bin` 中的链接。仓库脚本优先通过 [run-module-bin.mjs](../scripts/run-module-bin.mjs) 调用 Node CLI。

### 9.2 浏览器环境

Playwright 测试使用 Chromium。实际浏览器交互和截图工具还需要本机可检测到的 Chrome 或 Chromium 兼容浏览器。

### 9.3 真实模型烟测

`npm run smoke:agent-tools` 会访问真实模型及外部资源。常规自动回归可优先运行 `npm run smoke:runtime`。

### 9.4 宿主退出与清理

正常退出时，桌面关闭与自管宿主相连的标准输入管道，最多等待 5 秒后再尝试终止和回收进程。宿主检测到管道关闭后，会清理 Agent、LSP、shell 会话、后台任务、文件监听和 MCP 连接。桌面意外退出也会让管道关闭。通过 `CODEPAPR_SERVER_URL` 连接的外部宿主继续运行，由其启动者负责关闭。

## 10. 常见问题

### 10.1 依赖或文件被占用

- 安装后脚本仍异常时，检查 Node.js 版本、工作区依赖和同步目录中的 `.bin` 链接。
- TypeScript 构建遇到 `EPERM`、`EBUSY` 或 `EACCES` 时会短暂重试。持续失败时先关闭占用 `dist` 的监听进程，检查目录权限。若自动恢复也失败，按错误信息中的 `.tmp-tsc-*-previous` 路径找回旧输出。
- Windows 提示 `codepapr.exe` 正在使用时，先保存工作并关闭对应实例，或指定另一个绝对路径作为 `CARGO_TARGET_DIR`。

### 10.2 源码改动没有生效

按第 6.2 节确认所用入口。生产预览使用 `dist`，Agent 使用已打包的 `agent-runtime.mjs`，运行中的宿主需要重启。

### 10.3 Rust 检查或桌面启动失败

检查 `cargo -V`、`rustc -vV` 和工具链选择。新检出时先运行 `npm run build`，再检查 Tauri。优化构建还需确认 `dotnet --version` 输出 SDK 8 或更高版本。

### 10.4 桌面无法连接宿主

检查 `CODEPAPR_SERVER_BIN` 指向的文件，或运行 `npm run build:host-server -w @codepapr/ui -- --debug` 重新暂存调试宿主，再运行 `npm run debug`。使用外部宿主时，请检查监听地址和 `CODEPAPR_AUTH_TOKEN`。自管宿主无法绑定端口时，检查桌面标准错误中 `[codepapr-server] listening on …` 附近的日志。临时端口文件会在发现端口后清理。

### 10.5 Agent 工具烟测失败

先检查模型配置、密钥和浏览器是否可用。再运行 `npm run smoke:runtime`，用本地模拟服务检查宿主、工具和会话链路。
