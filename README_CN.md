# CodePapr

> **[codepapr.com](https://codepapr.com/)** — 官网 / 下载 / 文档

**本地优先的编码 Agent 运行时。Tauri 桌面工作台，底层是本地 `codepapr-server` 宿主。**

CodePapr 是一个围绕 LLM 前缀缓存效率设计的本地编码 Agent 系统。主 Agent 把任务分派给 **Explore**（代码分析）、**Scout**（网页搜索）、**Mentor**（架构指导）三个内置子代理，另有 **Verifier**（Goal 验收）、**Compactor**（上下文压缩）、**记忆管家**（维护 `.CodePapr/MEMORY.md`）三个运行时内部代理，也支持自定义子代理。文件读写、命令执行、Git 操作、浏览器预览、LSP 诊断都在本地完成。

---

> [English](README.md)

---

## 核心能力

| 能力 | 说明 |
|------|------|
| **Ask / Plan / Agent / App 四种模式** | 同一个 Runtime，从解释到执行再到交互式应用生成 |
| **宿主与客户端** | 桌面端与 CLI 均使用 JSON-RPC，可以分别启动私有宿主，也可以连接同一个本机宿主。 |
| **多 Agent 协作** | 主 Agent 通过 `task` 工具把任务分派给 Explore/Scout/Mentor 及自定义子代理 |
| **角色后台活动** | 在角色页的「后台活动」中单独开启。CodePapr 打开时，角色按设定间隔使用已配置的模型，可选搜索公开网页，并保留活动日志。每个角色的每日令牌上限可调整，默认 10,000,000。[使用说明](docs/USAGE.md#角色扮演) |
| **TodoList 任务规划** | Agent 自动创建并跟踪任务清单，支持进度汇报与重规划 |
| **项目记忆（自动维护）** | 偏好、约束和验证过的事实由记忆管家整理进 `.CodePapr/MEMORY.md`；可读、可改、可 diff，面板就是它的编辑器，保存后下一回合生效。 |
| **代码智能（LSP + AST）** | `lsp` 工具 9 个导航 action（跳转定义、引用、hover、文件/工作区符号、实现、调用层级），LSP 优先并自动降级 AST 项目图（结果带 source/confidence）；`list` 浏览目录树并附带逐文件轻量符号。ProjectGraph（UI 侧）另支持死代码检测、循环依赖、重构建议等 |
| **LLM 前缀缓存** | 三层提示词注入策略，最大化缓存命中降低成本 |
| **SEARCH/REPLACE Diff** | 批量检查目标文件，逐文件替换。遇到冲突时停止写入并报告结果。 |
| **MCP 协议支持** | 集成外部 MCP 工具服务器（stdio / SSE / Streamable HTTP）；内置 DuckDuckGo Search、Postgres、SQLite 预设；MCP 市场一键安装官方注册表服务器；逐服务器权限模式（只读 / 读写 / 危险）与变更操作确认流 |
| **App / 插件市场** | 从官方注册表安装 .papr 应用到**全局**或**项目**作用域，每个应用有独立 origin、CSP 与 SQLite 存储 |
| **Git 集成** | 8 个 Git action + diff 面板 + 安全回退（备份引用+撤销） |
| **对话重置** | 回到选定消息。有检查点时可预览文件变化，选择只重置对话或一并恢复代码。 |
| **对话轮次导航** | 右侧轮次指示条，悬停展开面板，点击跳转到任意轮次 |
| **全局搜索** | 工具栏搜索框，支持对话搜索和文件搜索双 Tab，键盘全操作 |
| **TaskChecklist 折叠** | 任务全部完成后自动折叠，新任务到达自动展开 |

## 架构

桌面端与 CLI 共用 Rust 核心库。独立的宿主进程通过 JSON-RPC 提供服务。

```
  ┌──────────────────────────┐        ┌──────────────────────────┐
  │  桌面客户端                │        │  codepapr-cli            │
  │  packages/@codepapr/ui   │        │  crates/codepapr-cli     │
  │  React + Monaco (WebView)│        │  ping/doctor/git/fs/     │
  │  @codepapr/core（Agent    │        │  shell/lsp/chat          │
  │  循环、缓存、工具）        │        └────────────┬─────────────┘
  │  src-tauri（bin codepapr）│                     │
  └────────────┬─────────────┘                     │
               │  JSON-RPC 2.0，行分隔             │
               │  TCP 127.0.0.1（或 stdio）        │
               └──────────────┬────────────────────┘
                              ▼
            ┌─────────────────────────────────────┐
            │  codepapr-server（宿主守护进程）       │
            │  crates/codepapr-server             │
            │  handler.rs → RPC 路由              │
            │  + initialize / ping                │
            └──────────────────┬──────────────────┘
                               ▼
            ┌─────────────────────────────────────┐
            │  codepapr-core（领域库）              │
            │  workspace_fs · git_operations      │
            │  shell · lsp · symbols · snapshot   │
            │  db（SQLite）· mcp_host · web         │
            │  agent_runtime（Node sidecar）        │
            └─────────────────────────────────────┘
```

桌面端负责窗口、浏览器、语音、文件导出、App 安装与 `codepapr-app://` 协议。宿主通过 `codepapr-core` 的 SQLite 和 Stronghold 模块读写设置与密钥。桌面端负责从旧版系统钥匙串迁移凭据。

### 进程生命周期

| 阶段 | 实际行为 |
|------|---------|
| **连接已有宿主** | 同时提供本机回环地址和端口 `CODEPAPR_SERVER_URL` 与令牌 `CODEPAPR_AUTH_TOKEN`。 |
| **启动私有宿主** | 默认在本机回环地址选择可用端口。指定 `CODEPAPR_SERVER_BIN` 时优先使用该路径。随桌面打包的宿主名为 `codepapr-host`。 |
| **握手** | 桌面端通过标准输入向子进程传递临时令牌，读出绑定端口，完成认证后发送 `initialize`。 |
| **事件** | Agent 消息、权限请求和 MCP 确认发回对应连接，桌面端再通过 Tauri 事件总线转发。 |
| **退出** | 保存回执最多等 5 秒。失败或超时可重试，有未发送的内容时先确认。退出时私有宿主清理子进程，外部宿主保持运行。 |

私有宿主断开后，桌面端在下一次调用时尝试重连。执行结果不明的请求不会自动重放。

完整职责表、数据流与市场内部机制见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 快速开始

### 环境要求

- Node.js 20.19+
- npm 9+
- Rust toolchain + Cargo — **`npm run build` 就需要**，因为 `@codepapr/ui` 的构建会编译 `codepapr-server` sidecar
- 调用真实模型时需要对应的服务凭据。本地构建与模拟对话测试无需模型密钥。

### 安装

```bash
npm ci
npm run verify
```

`npm run verify` 已包含工作区构建。UI 包会检查类型、编译 Rust 宿主、打包 Node Agent 运行时并构建 Vite 前端。

> Tree-sitter 语法包从 crates.io 拉取最新兼容版本。桌面端 / CLI 构建不再依赖 `--recurse-submodules`。

### 启动桌面端

```bash
npm run debug      # 开发模式（热重载）
npm run release    # 直接运行优化构建
npm run publish    # 生成安装包 (.dmg/.msi)
npm run publish:lite  # 单独构建 Lite，Windows 生成 .exe 和 .msi
```

桌面工作流会检查依赖和所选的 Rust 工具链，按需安装缺失组件或为本次构建临时选择工具链。release 与 publish 还会检查 .NET SDK。

**CodePapr Lite** 与完整版共用源码，保留对话、文件编辑、语法高亮、搜索、终端、Git 和项目历史。Agent 在 Web Worker 中运行。Lite 不打包或下载 LSP、Tree-sitter、Node.js、.NET 或 Java，省去语义跳转、语言诊断和编译器分析。构建 Lite 仍需 Node.js 和 Rust，无需 .NET SDK。Windows 在 `Release/` 中任选一个 Lite 安装包，建议用较小的 EXE。缺少 WebView2 的机器需联网安装该组件。详见[构建说明](docs/SETUP.md#73-构建桌面安装包)。

在 macOS 上，`npm run publish` 会通过 Finder 排列安装窗口里的 CodePapr 和 Applications 图标，并将 DMG 输出到 `Release/`。

### 直接跑宿主与 CLI

```bash
cargo build --locked -p codepapr-server -p codepapr-cli
npm run build:sidecar --workspace=@codepapr/ui

./target/debug/codepapr-cli doctor
./target/debug/codepapr-cli status
```

CLI 默认启动私有 stdio 宿主。用 `chat` 进行基础对话，用 `run` 通过桌面 Agent 运行时执行任务。权限和结构化输出选项见 `codepapr-cli run --help`。

如需共享宿主，在独立终端执行 `./target/debug/codepapr-server --port 0`。客户端将 `CODEPAPR_SERVER_URL` 设为输出的地址，将 `CODEPAPR_AUTH_TOKEN` 设为令牌文件的**内容**。分平台示例见[安装指南](docs/SETUP.md)。

## 四种工作模式

| 模式 | 适合 | 行为 |
|------|------|------|
| **Ask** | 解释、分析、建议 | 只读，不改文件不跑命令 |
| **Plan** | 拆解复杂任务并澄清需求 | 可写文件、执行命令。需要只读审阅时请选择 Ask。 |
| **Agent** | Bug 修复、功能实现 | 自主执行：搜索→修改→验证 |
| **App** | 数据可视化、探索 | 即时生成交互式应用；在沙箱面板渲染 D3/ECharts/Mermaid 等图表 |

## App / 插件市场

.papr 应用从官方注册表（`mmrqwe/codepapr-apps` → `registry.json`）安装到两个作用域之一：

| 作用域 | 位置 | 适合 |
|--------|------|------|
| `global` | `~/.codepapr/apps/<appId>/` | 跨项目通用工具 |
| `workspace` | `<workspace>/.CodePapr/apps/<appId>/` | 项目专属，可随仓库分发 |

发现时先扫全局再扫工作区——**同 `appId` 的工作区应用覆盖全局应用**。运行时目录解析走同一套优先级，所以一个应用的前端、后端和存储不会跨作用域错位。一个目录要算应用，必须同时满足：目录名是合法 app id、`manifest.json` 可解析、入口文件（`manifest.entry`，默认 `index.html`）存在。

每个应用有独立 origin `codepapr-app://<appId>/`、由权限推导的 CSP，以及紧邻 `manifest.json` 的私有 `db.sqlite`（永远不会通过协议输出）。权限是两轴模型——**本地访问 × 网络**——全局默认加逐应用覆盖，在`设置 → App`里配；manifest 另声明细粒度权限字符串，如 `storage:read`、`storage:write`、`http:get`、`fs:read`、`fs:write`、`agent:run:<agent>`。

## 项目配置

在项目根目录创建 `.CodePapr/` 目录：

| 文件/目录 | 用途 |
|-----------|------|
| `.CodePapr/AGENTS.md` | 全项目规则，注入所有 Agent 和子代理的系统提示词 |
| `.CodePapr/MEMORY.md` | 跨会话项目记忆，由记忆管家维护；面板是它的编辑器，每回合注入会话引导 |
| `.CodePapr/project.sqlite` | 项目级状态：会话、检查点、ProjectGraph 缓存 |
| `.CodePapr/agents/*.md` | 自定义子代理（YAML frontmatter + Markdown 正文） |
| `.CodePapr/skills/*/SKILL.md` | 可复用技能（搜索策略、排错流程、发布检查）；也支持平铺布局 `.CodePapr/skills/<name>.md`；技能市场一键安装 GitHub 技能 |
| `.CodePapr/commands/*.md` | 自定义提示词模板（`/name` 调用） |
| `.CodePapr/apps/<appId>/` | 工作区作用域的 .papr 应用（manifest、入口文件、私有 `db.sqlite`） |

全局状态住在 `~/.codepapr/`：`codepapr.sqlite`（设置）、`apps/`（全局应用）、`voices/` 与 `gpt-sovits/`（TTS 资源）。

### 内置命令

输入 `/` 呼出命令面板：

**主模型（深度推理）：** `/review` `/fix` `/test` `/explain` `/diagnose` `/refactor` `/doc` `/new` `/optimize` `/build`

**快速模型（更快、更便宜）：** `/search` `/lint` `/clean` `/commit` `/summary`

**本地（零 token）：** `/help` `/commands` `/undo`

**自主循环（双模型 Worker+Verifier）：** `/goal exec:<验证命令>` — 启动自主循环，Worker 执行 + Verifier 验收 + 客观条件判定，直到验证条件通过或限制耗尽。示例：`/goal exec:npm test`、`/goal 修复 auth 测试 | exec:npm test match:"\\d+ passed"`

按命令的 `model` 字段自动路由：声明 `model: 'fast'` 时走快速模型，未声明则使用主模型；自定义命令同样支持。

## 设置面板

`General / LLM / Search / Mentor / 高级 / App` 六个标签页：

- **General**：语言、调试、许可证
- **LLM**：主模型、快速模型、temperature、topP、maxTokens、thinking 模式、maxToolRounds
- **Search**：自部署 SearXNG 搜索（优先使用，失败自动降级到内置 Bing / Mojeek / Qwant / Wikipedia 等多源聚合）
- **Mentor**：子代理选择、自定义提示词、子代理参数（temperature/topP/thinking/maxTokens/maxToolRounds/maxDepth）、独立 Mentor 模型配置
- **高级**：上下文压缩（二级摘要模型/温度/输出上限；触发线固定为窗口 × 90%）、Goal 循环、Verifier、ProjectGraph 深度/文件数限制
- **App**：.papr 应用权限管理——全局默认（本地访问 × 网络）与逐应用两轴覆盖

详见 `packages/@codepapr/core/docs/CONFIGURATION.md` 完整参数参考。

## 内置子代理

| Agent | 用途 | 模型 | 工具 |
|-------|------|------|------|
| **explore** | 只读代码分析 | fast | read, read_image, list, graph, glob, lsp, diagnostics, grep |
| **scout** | 网页搜索 + 下载 | fast | websearch, webfetch, browser, read_image |
| **mentor** | 架构/算法指导 | 可配置独立模型 | 无 |
| **verifier**（内部） | Goal 验收——只读核实 Worker 是否真正达成目标（`/goal`） | `verifierModelTier` 档位（fast/primary/mentor） | read, grep, glob, list |
| **compactor**（内部） | 上下文压缩——确定性骨架仍超预算时做一次二级摘要 | `compactionModel` 档位（fast/primary） | 无 |
| **memory-curator**（内部） | 维护 `.CodePapr/MEMORY.md`（回合交付 / 压缩前两个卡点） | `compactionModel` 档位 | 无（纯推理） |

主 Agent 通过 `task` 工具分派子代理。每个子代理有**独立的 Session 和空白上下文**，只拿到委派的任务描述，主 Agent 的历史对话不会掺入。子代理整体超时 5 分钟，单次工具调用 90 秒。

> **Verifier**、**Compactor** 与 **memory-curator** 是运行时控制的内部代理（`internal: true`）——不经 `task` 工具暴露。Verifier 由 GoalRunner 验收循环调用；Compactor 由上下文压缩管线（轮间 + mid-loop）在确定性骨架仍超预算时做一次二级摘要；memory-curator 由记忆管线在交付 / 压缩前两个卡点调用。Compactor 与 memory-curator 零工具纯推理，墙钟预算沿用子代理默认 20 分钟。

## 验证

```bash
npm run audit:graph      # 比对离线项目图与 TypeScript 编译器的声明
npm run verify:ci        # lint、audit、构建、工作流与工作区测试
npm run verify           # 另检查 Tauri crate
npm run test:e2e:ui:install  # 首次安装 Chromium
npm run verify:full      # 另测 Rust、CLI、模拟 Agent、浏览器及工作台诊断
npm run smoke:desktop-native  # Windows 构建后单独验收，需要 WebView2
```

## 项目结构

```
crates/                    # Rust workspace（见根 Cargo.toml）
├── codepapr-core          # 领域库：fs/git/shell/lsp/symbols/db/snapshot/mcp/web/agent
├── codepapr-server        # 宿主守护进程（bin: codepapr-server）— JSON-RPC over TCP 或 stdio
└── codepapr-cli           # CLI 客户端（bin: codepapr-cli）

packages/
├── @codepapr/types        # 共享类型
├── @codepapr/common       # 日志等通用工具
├── @codepapr/core         # Agent/Session/缓存/ToolRegistry/BUILTIN_AGENTS/TodoList
├── @codepapr/api          # Provider (DeepSeek/OpenAI/Claude) 抽象
├── @codepapr/editor       # 编辑器集成
└── @codepapr/ui           # Tauri 桌面端 (React + Monaco)
    └── src-tauri/         # 桌面客户端 crate（bin: codepapr）
                           #   host.rs      — 连 codepapr-server 的 JSON-RPC 客户端
                           #   commands.rs  — Tauri 命令，大多是 RPC 代理
                           #   app_runtime* — codepapr-app:// 协议、App 扫描、端口
                           #   papr_runtime/— manifest、权限、SDK 注入、存储
```

Cargo workspace 成员为 `crates/codepapr-core`、`crates/codepapr-server`、`crates/codepapr-cli` 与 `packages/@codepapr/ui/src-tauri`。SQLite 持久化归 `codepapr-core::db` 所有，桌面端通过 RPC 访问——不再住在 Tauri crate 里。
