# CodePapr 系统设计文档

> 本文记录当前桌面端、CLI 与本地宿主之间的接口和数据归属。
> 上下文分层、记忆、缓存分区、TodoList、子代理等 TypeScript 侧主题，见 `docs/adr/ADR-001` … `ADR-014`、`docs/web/context-architecture.html` 与 `docs/USAGE.md`。

## 1. 定位

CodePapr 是本地优先的编码 Agent 运行时，主要由以下部分协作。

- 领域能力（文件系统、Git、Shell、LSP、符号、SQLite、快照、MCP、Web、Agent 运行时）实现在库 crate `codepapr-core`；
- 唯一对外服务的宿主进程是 `codepapr-server`；
- 桌面端（Tauri）和 CLI 都只是 **JSON-RPC 客户端**。

决策背景与取舍见 [ADR-012](./adr/ADR-012-host-client-split.md)。

## 2. 进程拓扑

```
  ┌──────────────────────────┐        ┌──────────────────────────┐
  │  桌面客户端 bin: codepapr │        │  CLI bin: codepapr-cli   │
  │  WebView: React + Monaco │        │  ping/doctor/status/git/ │
  │  @codepapr/core Agent 循环 │       │  fs/shell/lsp/chat/run   │
  │  src-tauri/src/host.rs    │        └────────────┬─────────────┘
  └────────────┬─────────────┘                     │
               │   JSON-RPC 2.0（行分隔 JSON）    │
               │   TCP 127.0.0.1  或  stdio        │
               └──────────────┬────────────────────┘
                              ▼
         ┌────────────────────────────────────────┐
         │  codepapr-server（宿主）                  │
         │  main.rs   : --port / --port-file / stdio│
         │  handler.rs → RPC 路由                  │
         │  tasks.rs  : 串行任务队列                 │
         └──────────────────┬─────────────────────┘
                            ▼
         ┌────────────────────────────────────────┐
         │  codepapr-core（领域库）                  │
         │  workspace_fs  git_operations  shell     │
         │  lsp / lsp_fallback / symbol_provider    │
         │  db（SQLite）  snapshot  mcp_host  web     │
         │  agent_runtime → Node agent-runtime.mjs │
         └────────────────────────────────────────┘
```

运行时一共涉及四类可执行体：客户端（`codepapr` / `codepapr-cli`）、宿主（`codepapr-server`）、Node agent sidecar（`agent-runtime.mjs`，由**宿主**拉起）、以及宿主管理的各类子进程（LSP server、shell、MCP stdio server）。

## 3. 包与 crate 职责

### 3.1 Cargo workspace（根 `Cargo.toml`）

| 成员 | bin | 职责 |
|---|---|---|
| `crates/codepapr-core` | —（lib） | 领域实现；不依赖 Tauri，可单独 `cargo test` |
| `crates/codepapr-server` | `codepapr-server` | RPC 路由 + 传输 + 事件广播 + 任务队列 |
| `crates/codepapr-cli` | `codepapr-cli` | 命令行客户端（clap `name = "codepapr"`） |
| `packages/@codepapr/ui/src-tauri` | `codepapr` | 桌面客户端；GUI 专属能力 + RPC 代理 |

### 3.2 npm workspace

| 包 | 职责 |
|---|---|
| `@codepapr/types` | 共享类型 |
| `@codepapr/common` | 日志等通用工具 |
| `@codepapr/core` | Agent / Session / 缓存分区 / ToolRegistry / BUILTIN_AGENTS / TodoList |
| `@codepapr/api` | Provider（DeepSeek / OpenAI / Claude）抽象与请求构造 |
| `@codepapr/editor` | 编辑器类型与工具 |
| `@codepapr/ui` | Tauri 桌面端（React + Monaco），含 `src-tauri` |

Agent 循环与提示词组装由 TypeScript 运行时负责。文件、Shell、符号等工具主要由宿主执行，涉及桌面界面的操作交回客户端。

## 4. 宿主协议

### 4.1 传输

桌面端通过本机 TCP 连接宿主。CLI 默认启动独立的 stdio 宿主，也能连接 TCP 宿主。两者共用 `codepapr-core/src/host_rpc.rs`，每行一个 JSON-RPC 对象，参数采用命名字段。传输和客户端管理分别见 `codepapr-server/src/main.rs`、`client.rs`、`output.rs`。

### 4.2 启动

- 设置 `CODEPAPR_SERVER_URL` 时同时提供 `CODEPAPR_AUTH_TOKEN`。CLI 还支持 `--server` 和 `--auth-token`。只接受本机回环地址。独立启动和令牌文件用法见[安装指南](SETUP.md)。
- 桌面默认创建私有宿主。显式路径 `CODEPAPR_SERVER_BIN` 优先，随桌面分发的宿主名为 `codepapr-host`，便于和 Cargo 为 CLI 生成的 `codepapr-server` 共存。
- 私有宿主使用 `--port 0 --port-file <path> --auth-stdin --exit-on-stdin-close`。桌面通过标准输入发送一行临时令牌并保持管道打开，从端口文件或标准错误输出取得端口。连接完成认证后发送 `initialize`。
- Node 运行时由宿主按需启动。每个客户端连接可以在多个回合中复用自己的进程。

### 4.3 请求与响应

带 `id` 的请求需要响应，包括显式的 `null`。省略 `id` 表示通知。客户端按请求 ID 匹配回复，在超时、取消或断线时移除等待项。宿主限制并发请求数和待写响应的数量与总字节数，另为取消和权限应答预留处理能力。

私有宿主断线后，桌面端在后续调用中串行重连。只有确认尚未发出的请求才可自动重试。连接中断时已经提交的写操作可能完成，调用方应先重新读取目标状态。外部宿主由其启动者负责恢复。

### 4.4 事件

宿主以 `event` 通知携带 `{ event, payload }`，桌面转发到 Tauri 事件总线。文件变更等共享事件可广播。Agent 帧、权限请求、MCP 确认、前台取消标识和队列结果均有对应的客户端连接。运行时和审批使用跨重启不复用的随机标识。宿主意外断开时，桌面为活跃运行时补发 `agent-runtime://exit`。

### 4.5 关闭

1. 关闭主窗口或退出应用会触发 `codepapr:flush-settings`。前端先暂停待发队列，等表单、设置、角色、后台活动、对话及各项目的保存操作结束，再发 `codepapr:flush-complete`。桌面异步等待同一请求的回执，最多 5 秒。保存失败或超时可以重试。若仍有未保存的编辑内容、草稿、待发消息或已提交但尚未进入会话历史的输入，回执会带上 `unsent` 标记，请用户确认是否放弃。回执不含草稿或附件内容。
2. 桌面端关闭私有宿主的标准输入，给宿主清理子进程的时间。超时才终止仍由本进程持有的宿主。连接外部宿主时，退出桌面不会停掉整个宿主。
3. TCP 断线会结束该连接的前台命令及排队任务。stdio 输入结束后，私有宿主会回收交互终端与 Agent，并允许普通管道命令返回结果。宿主退出时统一处理 LSP、后台任务、文件监听和 MCP 等资源。

## 5. 职责划分

| 模块 | 主要职责 |
|---|---|
| React 与 TypeScript | 交互、工作区及对话状态、Agent 调度、工具响应和模型配置 |
| Tauri 客户端 | 窗口与事件、RPC 代理、浏览器、TTS、文件导出、App 协议与安装、旧版系统钥匙串迁移 |
| `codepapr-server` | 连接认证、请求分发、连接级生命周期、任务调度与事件投递 |
| `codepapr-core` | 文件、Git、Shell、语言服务、SQLite、设置保险库、MCP、快照、Node 进程和工具实现 |

桌面端通过 `db/loadSettings` 和 `db/saveSettings` 读写设置。宿主使用共享的 `settings_vault` 处理 Stronghold 凭据。兼容方法 `secrets/import` 只写入宿主的内存存储。Papr App 的本地存储接口通过权限校验后，可直接调用核心库的 SQLite 方法。

## 6. RPC 接口

以 `crates/codepapr-server/src/handler.rs` 及同名目录的分发逻辑为准。新增 Tauri 命令时同步检查 `commands.rs` 的字段和 `main.rs` 的注册项。

| 方法族 | 职责 |
|---|---|
| `initialize`、`ping` | 能力发现和连通性 |
| `fs/`、`git/`、`snapshot/` | 文件读写、搜索、版本控制和回退 |
| `shell/`、`task/` | 前台命令、后台服务、交互终端和串行队列 |
| `agent/`、`mcp/`、`web/` | Agent 生命周期、外部工具和网络操作 |
| `lsp/`、`symbols/` | 语言服务与符号分析 |
| `db/`、`secrets/import` | 应用和项目数据、兼容密钥导入 |

`task/enqueue` 返回 JavaScript 可精确表示的任务 ID。同一连接用 `task/poll` 取一次结果，包含 Rust 的 `{ Ok: value }` 或 `{ Err: message }`。用 `task/cancel` 放弃结果，并中止尚在排队的任务或前台命令。已启动的文件读取可能在后台结束。

## 7. 数据流

### 7.1 一次工具调用

```
React 组件 / Agent 循环
   │  invoke("read_text_file", { workspacePath, relativePath })
   ▼
src-tauri/src/commands.rs   #[tauri::command]
   │  host::call(app, "fs/readTextFile", params)
   ▼
host.rs  → {"jsonrpc":"2.0","id":N,"method":"fs/readTextFile",...}\n
   ▼  TCP 127.0.0.1
codepapr-server  handler.rs → 参数校验 →
   ▼
codepapr_core::workspace_fs::read::read_text_file(...)
   ▼  原路返回 {"jsonrpc":"2.0","id":N,"result":...}
host_rpc.rs → pending[N].send(Ok(result)) → Tauri 命令返回 → UI
```

### 7.2 一条事件

```
codepapr_core::workspace_fs::watcher
   │  sink.emit("workspace-files-changed", {})
   ▼
codepapr-server 封装为通知
   │  {"jsonrpc":"2.0","method":"event",
   │   "params":{"event":"workspace-files-changed","payload":{}}}\n
   ▼
host.rs connect_tcp → app.emit("workspace-files-changed", {})
   ▼
React listen("workspace-files-changed", ...)
```

Agent 流式输出走同一条通道：`agent/start` 拿到 `runtimeId`，之后每一帧都是 `agent-runtime://frame` 事件。桌面端在 `agent/start` 时把 `resourceDir` 传给宿主，宿主据此定位并拉起 `agent-runtime.mjs`。

## 8. 持久化与 SQLite 所有权

SQLite 由 `codepapr-core::db` 管理，主要通过宿主读写。下表列出三个数据库以及独立的项目记忆文件。

| 库 | 路径 | 内容 |
|---|---|---|
| App DB | `~/.codepapr/codepapr.sqlite` | 全局 UI 设置、provider / model / 采样参数、角色、最近工作区 |
| Project DB | `<workspace>/.CodePapr/project.sqlite` | 会话与消息、项目状态、checkpoint、context surface、ProjectGraph 缓存 |
| Project Memory | `<workspace>/.CodePapr/MEMORY.md` | 跨会话项目记忆（记忆管家维护；每回合注入 Session Bootstrap） |
| Papr App DB | `<appDir>/db.sqlite` | 单个 .papr 应用的键值存储与 inbox |

目录常量（`crates/codepapr-core/src/db/mod.rs`）：`APP_DATA_DIR = ".codepapr"`、`APP_DB_FILE = "codepapr.sqlite"`、`PROJECT_STORAGE_DIR = ".CodePapr"`、`PROJECT_DB_FILE = "project.sqlite"`、`PAPR_APP_DB_FILE = "db.sqlite"`。

首次建库时，宿主在同一笔事务中导入旧版 `state.json` 或含会话的 `project.json`。若早期版本已建库却只保存了旧快照，读取会话列表时会先检查会话表（含归档）与项目元数据。两者都为空时才补做导入。导入失败会保留原文件，旧回退点按消息 ID 关联到所属会话。

桌面端按项目串行保存。加载会话取得的 `history_revision` 随写入返回宿主，在 SQLite 写锁下比对。归档、恢复和消息变更都会刷新版本。重置和撤销将对话、撤销记录及回退点清理放在同一笔事务里。删除会话还要核对创建时间和归档状态。主表写入失败时保留原有兼容快照。清理被其他读者阻塞时会提示已保存、待清理，在同一项目下次保存时重试。

文件回退另有确认步骤。预览返回工作区状态标识，执行前会重新校验。校验后仍可能有外部程序写文件，磁盘操作与 SQLite 提交之间也没有跨资源事务。发生保存错误时，先保留需要的消息并核对工作区文件。

桌面端与 CLI 的宿主通过 `shared::atomic_write::StagedFile` 在目标文件旁创建 `.cp-<16 位十六进制数>.tmp`。写入期间宿主持有文件锁，完整写入并同步后才重命名。文件列表、搜索、快照和批量暂存通过文件名与锁识别正在写入的临时文件。切换分支时只改动两次提交间有差异的路径，回滚前也会核对刚写入的内容。

正常取消或失败时，宿主会尝试清理本次写入的临时文件。宿主异常终止后，系统释放文件锁，遗留文件可能含未保存的内容，也可能与用户文件同名。重启时不会按名称删除或忽略它们。批量提交前请先核对这些文件，必要时移到项目外保存。

v9 迁移将仍有效的已确认记忆写入 `.CodePapr/MEMORY.md`，保留已有文件。无法核实完整导出时，会保留可恢复的旧记录。详见 [ADR-016](./adr/ADR-016-memory-v5-memory-md.md)。

退出时前端会等待对话与设置等保存队列，详见 §4.5。

## 9. 子系统所有权

| 子系统 | 进程归属 | 说明 |
|---|---|---|
| 文件系统 / watcher | 宿主 | `fs/startWatcher` 启动，变更防抖后发 `workspace-files-changed`；外部路径访问授权（grant / revoke / yolo）也在宿主 |
| Shell | 宿主 | 前台执行、后台任务、交互式会话全在 `codepapr-core::shell`；沙箱参数走 `sandbox` 字段 |
| LSP | 宿主 | `codepapr-core::lsp` 按语言族拉起 stdio server 并在工作区内复用；托管安装进度走 `codepapr://lsp-managed-status`；不可用时降级 `lsp_fallback` / `symbol_provider`（tree-sitter） |
| MCP | 宿主 | `mcp_host` 管理 stdio / SSE / Streamable HTTP 连接；变更类工具发 `mcp-confirm-request`，答复走 `mcp/confirmResponse` |
| Agent runtime | 宿主 | `agent_runtime` 拉起 Node `agent-runtime.mjs`；工具实现在 `agent_runtime_tools` / `agent_runtime_lsp`；权限请求以事件上抛，`agent/respondPermission` 回答 |
| 快照 / 回退 | 宿主 | `snapshot` 提供 shadow git 快照、diff、restore plan / execute / undo |
| Web | 宿主 | `web` 提供多引擎搜索聚合、抓页、下载 |
| 任务队列 | 宿主 | `task/enqueue`、`task/poll` 与 `task/cancel`，按宿主串行执行，结果归发起连接 |
| 浏览器（headless / 内置） | 客户端 | `browser/`（headless_chrome）与 `embedded_browser/`（多 WebView，macOS 下 WKWebView 截图） |
| TTS | 客户端 | `tts/`：GPT-SoVITS server 子进程、rodio 播放、WebSocket 批量合成、安装器、微调 |
| 密钥 | 共享核心库 | `settings_vault.rs` 负责 Stronghold 凭据，桌面端 `vault.rs` 负责旧版钥匙串迁移 |
| Papr App 运行时 | 客户端 | `app_runtime*.rs` + `papr_runtime/`，见 §10 |

## 10. Papr App 市场与运行时

完整决策见 [ADR-013](./adr/ADR-013-app-install-scope.md)。

### 10.1 注册表与安装

- 官方注册表：`https://raw.githubusercontent.com/mmrqwe/codepapr-apps/main/registry.json`（`src/tools/marketAppApi.ts`）；
- 前端 `src/tools/marketAppInstall.ts` 逐文件下载后调 Tauri 命令 `papr_install_app_files` 落盘（`src-tauri/src/app_market_install.rs`）；
- 安装范围为全局或当前工作区。更新先校验暂存目录的清单和入口，停止对应后台，再替换目录。保留原有 `db.sqlite`、关联文件与 `data/`，替换失败时尝试回滚。

### 10.2 位置与优先级

| 作用域 | 目录 |
|---|---|
| `global` | `~/.codepapr/apps/<appId>/` |
| `workspace` | `<workspace>/.CodePapr/apps/<appId>/` |

`scan_workspace_apps`（`app_runtime_pt3.rs`）先扫全局写入 map，再扫工作区**覆盖同 `appId`**，最后按 `appId` 排序；每项带 `scope` 字段下发。运行时的 `codepapr_core::db::resolve_app_dir` 使用同一优先级（工作区 manifest 优先 → 全局 manifest → 回退路径），保证前端 / 后端 / 存储三者指向同一目录。

被认为是应用的条件：目录名通过 `is_valid_app_id` + `manifest.json` 可解析 + 入口文件（`manifest.entry`，默认 `index.html`）存在。

### 10.3 `codepapr-app://` 协议

- 每个应用一个 origin：`codepapr-app://<appId>/<file>`（兼容旧形式 `codepapr-app://localhost/<appId>/<file>`）；
- `__papr_sdk.js` 是保留路径，返回注入的 Papr SDK（`src-tauri/resources/papr-sdk.js`）；
- `is_unservable_app_file` 拦住 `db.sqlite`、`db.sqlite-wal`、`db.sqlite-shm` 以及任意 `.sqlite`（大小写不敏感、含子目录）；
- 快照 / 导出（`papr_snapshot_app` / `papr_export_app`）跳过 `node_modules`、`.versions`、`data`、`db.sqlite*`。

### 10.4 权限与 CSP

两轴模型：本地访问（`PaprLocalAccess`）× 网络（`bool`），全局默认 + 逐应用覆盖（`papr_get_app_settings` / `papr_set_app_settings`，持久化走 `db/paprLoadPermissionSettings` / `db/paprSavePermissionSettings`）。manifest 的 `permissions` 声明细粒度权限（`storage:read`、`storage:write`、`http:get`、`fs:read`、`fs:write`、`agent:run:<agent>`），由 `permission::check_permission` 在命令入口校验。

`build_app_csp`（`app_runtime_pt3.rs`）根据两轴生成 CSP：

- 网络**关**：`connect-src 'self'`（加自身后端 `http://localhost:<port>` / `http://127.0.0.1:<port>`）、`form-action 'none'`、`img-src 'self' data: blob:`、`script-src` 不放行 `https:`；
- 网络**开**：追加 `https: http: wss: ws:`、`img-src` 加 `https:`、`form-action` 加 `https:`、`script-src` 加 `https:`（CDN 图表库）；
- 始终：`default-src 'none'`、`worker-src 'self' blob:`、`frame-src 'self' blob:`（供 `<a download>` 与隐藏 iframe 下载）。

### 10.5 后端应用

manifest 可声明 `command` / `args` / `port`。`app_runtime_pt2.rs` 先探测端口（`port_has_listener`、`check_port_available_detail`），用 `lsof` / `netstat` 找占用者 PID，并校验绑定地址是否为回环；声明端口被占时 `allocate_app_port` 另选一个。

## 11. 关键源码定位

### 11.1 宿主与领域层（Rust）

- `crates/codepapr-server/src/main.rs`：CLI 参数、TCP / stdio 两种服务循环、端口写盘与 `listening on` 日志
- `crates/codepapr-server/src/handler.rs` 与 `handler/` 负责 RPC 分发和参数校验，`client.rs` 维护连接级状态
- `crates/codepapr-server/src/tasks.rs`：串行任务队列
- `crates/codepapr-core/src/host_rpc.rs` 负责桌面端与 CLI 共用的请求、响应和断线处理
- `crates/codepapr-core/src/events.rs`：`EventSink` / `FnEventSink` / `NoopEventSink`
- `crates/codepapr-core/src/workspace_fs/`：读写、搜索、watcher（`watcher.rs`）、项目统计（`stats.rs`）
- `crates/codepapr-core/src/git_operations/`：git2 封装
- `crates/codepapr-core/src/shell/`：前台/后台/会话与 `sandbox`
- `crates/codepapr-core/src/lsp.rs` / `lsp_managed_tools.rs` / `lsp_fallback.rs`：LSP 管理、托管安装、内建降级
- `crates/codepapr-core/src/symbol_provider.rs`：tree-sitter 符号与项目图
- `crates/codepapr-core/src/db/mod.rs`：三处 SQLite、`global_apps_dir()`、`resolve_app_dir()`
- `crates/codepapr-core/src/snapshot/`：shadow git 快照与回退
- `crates/codepapr-core/src/mcp_host.rs` / `mcp_sse.rs`：MCP 客户端与确认流
- `crates/codepapr-core/src/web/`：搜索聚合、抓页、下载
- `crates/codepapr-core/src/agent_runtime.rs` / `agent_runtime_tools.rs` / `agent_runtime_lsp.rs`：Node sidecar 与工具实现
- `crates/codepapr-cli/src/main.rs` / `rpc_client.rs` / `commands/`：CLI 入口与子命令

### 11.2 桌面客户端（Rust）

- `packages/@codepapr/ui/src-tauri/src/host.rs`：JSON-RPC 客户端、sidecar 拉起、事件转发、`shutdown()`
- `.../src/main.rs`：Tauri 构建、协议注册、命令登记、退出清理
- `.../src/commands.rs`：Tauri 命令（绝大多数为 `host::call` 代理）
- `.../src/app_runtime.rs` 与 `app_runtime_pt1/pt2/pt3.rs`：`codepapr-app://` 协议、端口探测、CSP、App 扫描
- `.../src/app_market_install.rs`：市场安装 / 卸载落盘
- `.../src/papr_runtime/`：`manifest.rs`、`permission.rs`、`app_context.rs`、`app_storage.rs`、`services.rs`、`sdk_inject.rs`、`protocol.rs`
- `.../src/vault.rs` 负责迁移旧版系统钥匙串
- `.../src/browser/`、`embedded_browser/`、`tts/`、`file_export.rs`、`asset_scope.rs`、`character_card.rs`、`power.rs`：GUI 专属能力
- `.../resources/papr-sdk.js`：注入 iframe 的 `window.papr` API

### 11.3 前端 / TypeScript

- `packages/@codepapr/core/src/agent/Agent.ts`：工具循环与会话执行入口
- `packages/@codepapr/core/src/agent/agentConfig.ts`：`BUILTIN_AGENTS`
- `packages/@codepapr/core/src/cache/`：三分区缓存
- `packages/@codepapr/api/src/request/RequestBuilder.ts`：请求构造与校验
- `packages/@codepapr/ui/src/store/agentStore.ts`：桌面端主编排器
- `packages/@codepapr/ui/src/tools/marketAppApi.ts` / `marketAppInstall.ts`：应用市场
- `packages/@codepapr/ui/src/utils/marketAppTypes.ts`：`AppInstallScope`、`PaprAppListing`
- `packages/@codepapr/ui/src/papr/usePaprBridge.ts`：iframe ↔ 主窗口 IPC

### 11.4 构建脚本

- `packages/@codepapr/ui/scripts/prepare-host-server.mjs` 编译 `codepapr-server` 并准备 `codepapr-host-<target>`
- `packages/@codepapr/ui/scripts/build-sidecar.mjs`：esbuild 打包 `agent-runtime.mjs`
- `packages/@codepapr/ui/scripts/tauri-cli.mjs`：`dev` / `build` 前置钩子
- `scripts/run-desktop-workflow.mjs`：`debug` / `release` / `publish` / `root-check-tauri` 编排
- `packages/@codepapr/ui/src-tauri/tauri.conf.json` 配置 `externalBin`（codepapr-host）与 `resources`（agent-runtime.mjs）

## 12. 延伸阅读

| 主题 | 位置 |
|---|---|
| 宿主 / 客户端拆分决策 | `docs/adr/ADR-012-host-client-split.md` |
| App 双作用域决策 | `docs/adr/ADR-013-app-install-scope.md` |
| 上下文分层 / Surface / 压缩事务 / 渲染参数冻结 / checkpoint v3 | `docs/adr/ADR-001` … `ADR-007`、`docs/web/context-architecture.html` |
| 项目记忆（双区 → 零审核 → 账本 → v5 MEMORY.md 文件 + 管家） | `docs/adr/ADR-008` … `ADR-011`、`ADR-014`、`ADR-016` |
| 安装、验证、发布与排错 | `docs/SETUP.md` |
| 日常使用与工具清单 | `docs/USAGE.md`、`docs/web/tool-inventory.html` |
| 参数参考 | `packages/@codepapr/core/docs/CONFIGURATION.md` |
