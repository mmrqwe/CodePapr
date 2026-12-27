# 使用手册

## 快速上手

准备好本地项目和可用的模型服务。从源码启动时先安装依赖并按 [README](../README.md) 配置 Rust 和桌面开发环境，在仓库根目录运行 `npm run debug`。

1. 首次启动时填写 DeepSeek API Key，选择模型并点击「保存并开始」。也可选「配置 OpenAI、Claude 或本地模型」进入 **设置 → LLM**，或跳过后再配置。
2. 打开项目文件夹。已保存的会话和项目配置会随工作区载入。
3. 选择 Ask、Plan、Agent 或 App，输入任务并发送。

## 四种工作模式

| 模式 | 适合 | 行为 |
|------|------|------|
| **Ask** | 解释、分析、建议 | 只读，可查看文件和 Git 状态、差异、历史 |
| **Plan** | 复杂任务拆解 | 可用 `question` 澄清需求，也可修改文件和执行命令 |
| **Agent** | Bug 修复、功能实现 | 自主执行：搜索→修改→验证 |
| **App** | 数据可视化、交互应用 | 即时生成交互式应用；支持 Papr SDK（`window.papr`）调用 Agent/存储/HTTP/文件系统 |

仅需方案或审查时，选 **Ask**。该模式禁用 `write`、`edit`、`patch`、`bash` 等变更工具，`git` 只允许 `status`、`diff` 和 `log`。**Plan** 保留写入权限，执行前不一定会请求确认。

## Papr App 开发

Papr 是 CodePapr 的应用运行时。AI 生成的 App 可以直接在桌面端运行，通过 SDK 调用 CodePapr 的能力。

### .papr 格式

项目应用的源码位于 `.CodePapr/apps/<appId>/`。使用 `papr.db` 后，安装目录内会生成 `db.sqlite`。

```
.CodePapr/apps/my-app/
├── manifest.json     ← 元数据 + 权限 + Agent
├── index.html        ← 骨架（link CSS + module 入口）
├── css/theme.css
├── js/main.js        ← ES module 入口
├── js/db.js / ui.js / agent.js / api.js  ← 按职责拆开
└── db.sqlite         ← papr.db 数据（运行时生成）
```

manifest.json 示例：

```json
{
  "spec": "papr/0.1",
  "name": "Todo App",
  "version": "0.1.0",
  "local": "read",
  "network": true,
  "agents": [{
    "name": "assistant",
    "model": "main",
    "systemPrompt": "你是一个任务管理助手",
    "tools": ["read", "websearch"],
    "maxToolRounds": 20
  }]
}
```

### Papr SDK API

HTML 中自动注入 `window.papr`，无需手动引入：

```javascript
// 键值按安装副本保存。全局副本的数据库跨工作区共享。
await papr.db.set('theme', 'dark');
const theme = await papr.db.get('theme');

// AI Agent 调用（带进度回调）
const run = papr.agent.run(
  { agent: 'assistant', task: '分析数据' },
  (event) => { console.log(event.type); }
);
const result = await run;
// → { content: "...", steps: [{name:'read', status:'success'}, ...] }

// HTTP 请求
const data = await papr.http.get('https://api.example.com/data');
const updated = await papr.http.request({
  method: 'PUT',
  url: 'https://api.example.com/item',
  headers: { Authorization: 'Bearer …', 'Content-Type': 'application/json' },
  body: JSON.stringify({ ok: true }),
});

// 文件读写（限定 app data 目录；writeFile 自动创建父目录；二进制用 encoding: 'base64'）
await papr.fs.writeFile('config.json', JSON.stringify(config));
await papr.fs.writeFile('icon.png', pngBase64, { encoding: 'base64' });
const exists = await papr.fs.exists('icon.png');
const files = await papr.fs.list();

// 接收编程 Agent 的推送（app_publish 工具 → papr://event）
const off = papr.events.on('cards', (evt) => {
  // evt: { channel, seq, ts, payload }
  applyToBoard(evt.payload);
});
// 启动时先回放历史（保留最近 200 条），再监听实时事件
const history = await papr.db.get('inbox:cards');
```

**`papr.agent.run` 的运行规则**

- 调用时传入的 `model` 优先于清单中的 `agents[].model`。省略两者时沿用 App 子代理设置。可指定 `primary`、`fast` 或 `mentor`，后两项未启用或未填模型名时回退到主模型。具体模型 ID 必须唯一匹配一个已启用的配置，未匹配或重名时返回 `MODEL_ERROR`。
- 工具轮数取清单 `agents[].maxToolRounds`、App 子代理上限（默认 50）和全局上限三者中的最小值。未声明时只看后两项。搜索与其他工具共用轮数。
- **空闲超时**取 300 秒与当前工具 IPC 超时加 30 秒中的较大值。进度事件重置计时，等待授权期间暂停。请求执行 600 秒的 `bash` 命令时，按默认设置允许 645 秒空闲，命令结束后恢复常规时限。
- 如需取消，在停止按钮的处理函数中调用 `await papr.agent.cancel(run.reqId)`。取消成功后，原来的 `await run` 会抛出 `code` 为 `CANCELLED` 的错误。请求已结束时，取消调用会返回 `NOT_FOUND` 错误。
- 只有声明 `inheritContext.projectMemory: true` 且当前设置允许时，才会读取所属工作区的最新项目记忆。切换工作区会结束该请求，可在当前工作区重试。

### 创建 App

切换 **App 模式**，用自然语言描述想要的 App。Agent 用 `write` / `edit` / `patch` 把 `manifest.json`、骨架 `index.html` 以及 `css/`、`js/` 写到 `.CodePapr/apps/<appId>/`，再调用 `app_render({ appId })` 打开到应用面板。`app_render` 只挂载已落盘的应用，不会写文件。修改后再次 `app_render({ appId })` 即可刷新（面板仍可导出 zip）。

### Agent 推送（app_publish + inbox）

看板、进度面板、成果画廊这类「Agent 干活、App 展示」的场景，用 `app_publish` 工具打通：

1. **App 声明频道契约**——需要编程 Agent 推送时，在 `manifest.json` 写 `inbox`（这是 opt-in：声明后契约会进入 Agent 会话上下文；自刷新股票条/时钟不要声明）：

```json
{
  "spec": "papr/0.1",
  "name": "团队看板",
  "kind": "plugin",
  "inbox": {
    "cards": {
      "description": "看板卡片操作",
      "example": { "op": "add", "card": { "title": "修复登录", "column": "todo" } }
    }
  }
}
```

2. **App 订阅事件**——页面里 `papr.events.on('cards', cb)` 实时接收；启动时用 `papr.db.get('inbox:cards')` 回放历史（数组 `{seq, ts, payload}`，保留最近 200 条）。
3. **Agent 推送**。在 Agent、Plan 或 App 模式调用 `app_publish({ appId, channel, payload })`。优先按上下文中已启用插件的频道及示例推送。找不到目标时，用 `app_list` 查询应用、启用状态和 `inbox` 频道。

特性：

- **持久化 + 实时双通道**：事件先原子写入 App 的 `db.sqlite`（并发安全，不丢事件），App 已挂载时再经 `papr://event` 实时送达；未挂载时事件还会进入约 30 秒的短实时队列（`queued`），随后被打开（含被推送自动揭开）仍能实时收到，更晚打开则靠下次打开回放历史。实时事件与回放可能重叠，App 应按 `seq` 去重
- **会话目录**：只有声明了 `inbox` 且已启用的插件（以及声明了 inbox 的全屏 App）会进会话上下文；说明书会截断 example，避免浪费 token
- **契约校验**：推送未声明频道会被拒绝并列出可用频道及描述，Agent 可自我纠正
- `inbox:*` 键只由 `app_publish` 写入，App 端只读；`payload` 上限 256KB
- 子代理默认可用 `app_publish`（自定义子代理可在 `tools` 白名单中增删）；Ask 只读模式禁用

### 权限（两轴模型）

App 的访问权限由**两个正交轴**组成，在 `manifest.json` 中声明：

| 轴 | 取值 | 能力 |
|---|---|---|
| `local` | `none` | 纯计算，仅 `papr.db` / `papr.fs`（app 自有沙箱，永远可用） |
| `local` | `read` | + 读取项目文件（Agent 只读工具 read/grep/list/lsp/diagnostics 等） |
| `local` | `write` | + 修改项目文件并执行命令（Agent write/edit/patch/bash，直接写项目文件） |
| `network` | `true` | 允许 `papr.http`、网页搜索和 MCP 工具。stdio MCP 服务还要求 `local` 至少为 `read` |
| `network` | `false` | 禁用上述网络能力，限制 iframe 加载外部资源 |

后端服务需要 `command`、`port` 和至少 `read` 的本地权限。插件不能声明后端服务或 `local: "write"`。进程级沙箱仅在 macOS 生效，Windows 和 Linux 上请只运行可信后端和命令。

- 旧 `level` 字段（0-3）仍兼容：0→`{none,关}`、1→`{read,关}`、2→`{read,开}`、3→`{write,开}`

在 `agents[].tools` 中声明所需工具。内置 `local_time_now` 无需文件权限，`read` 档可用 `read`、`grep`、`list`、`lsp`、`diagnostics`、`read_image`、`skill_load`，`write` 档另可用 `write`、`edit`、`patch`、`bash`。启用网络后可用 `websearch`、`webfetch`。旧版 `todo` 声明仍可读取，App Agent 不执行该工具。

**设置 → App** 中的默认权限适用于未声明访问档的应用。单个应用可进一步收窄权限。保存后，有效权限改变的托管后端会停止并按新权限尝试重启。本地权限降至 `none` 时保持停止。

### 应用管理面板

在右侧 **App** 面板单击选中，双击或点击「打开」。普通应用会按需启动后端，插件可「钉住」或「收起」。面板也支持手动启动、停止、删除和导出。

项目和全局安装的 `appId` 相同时，当前项目的应用优先。删除会同时移除当前副本的应用数据，删除全局副本会影响使用它的其他项目。如需保留数据，请在应用市场卸载时勾选「保留本地数据（papr.db）」。导出的 ZIP 不含 `db.sqlite` 或 `data/`。

### App 工具

默认工具面下，各模式都能用 `app_list` 查询应用，除 Ask 外都能用 `app_publish` 推送。仅 App 模式提供 `app_render`、`app_start`、`app_stop`、`app_delete`，分别用于挂载、启动、停止和删除应用。

## 配置

在 **设置** 中切换以下九个标签页。

- **通用**、**外观** — 语言、工具面、已归档会话、主题和强调色。
- **LLM** — 添加或编辑模型配置，测试连接，分别指定主模型、快速模型和导师模型。编辑完成后还要在设置窗口点击「保存」。
- **搜索**、**MCP** — 配置 SearXNG、MCP 服务和允许 Agent 使用的工具。
- **子Agent**、**LSP** — 配置 Explore、Scout、Mentor，按语言开关语言服务器。
- **高级**、**App** — 调整压缩、Goal、项目图、插件显示和应用权限。

使用 OpenAI 官方接口时，在 **LLM → 编辑配置 → 快速模板预设** 选择 [GPT‑6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra) 或 [GPT‑6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) 的 Responses 配置。Astra 始终推理，关闭自定义强度时默认使用 `medium`。旧配置的 `none` 和 `minimal` 按 `low` 发送，Chat Completions 的 `max` 按 `xhigh` 发送，详见 [OpenAI 推理参数](https://developers.openai.com/api/docs/guides/reasoning#reasoning-effort)。Luna 在 Chat Completions 携带工具时使用 `none`。要同时开启推理和工具，请用 Responses。选择新模板不会自动切换当前角色或提高默认上下文预算。

升级后，如果旧配置选了 DeepSeek，却只保存了一个非官方地址，CodePapr 会把该地址和对应凭据放进「旧版地址（请核对）」自定义配置。确认服务地址、模型和密钥匹配后，再把需要的角色指向它。删除主模型配置前请先更换主模型。确认删除正在使用的快速模型或导师模型配置后，相应角色会停用，请重新选择配置并启用。

在 **App** 中重置权限只影响当前项目，其他项目和全局默认值保持不变。重置可能放宽已有的限制，确认前请核对。

连接失败、临时限流或服务暂不可用时，默认最多尝试 6 次，含首次请求。重试前依次等待 1、2、4、8、16 秒。收到 429 或 503 时，如服务端用 `Retry-After` 指定更长的等待时间，会按其要求等待。超过 30 秒时停止自动重试并显示错误。已开始接收的流中断时，另按流式重连策略处理。

保存失败时，窗口保留本次编辑并显示原因。如果应用权限已保存而其他设置失败，按提示重试剩余部分。读取已有设置失败时会暂停保存，请先重试加载。语音在角色面板配置。

**通用 → Agent 工具面** 中，「默认」按工作模式提供工具。「极简」仅保留 `read`、`edit`、`write`、`grep`、`bash`、`websearch`、`webfetch`，仍受模式限制，且不加载 MCP 和 App 专用工具。极简模式下的 `bash` 仍能执行命令。保存后下一条消息生效。CLI 对应 `codepapr-cli run --tools-preset minimal`。

## 内置子代理

| Agent | 用途 | 模型 | 工具 |
|-------|------|------|------|
| **explore** | 只读代码分析 | fast | read, read_image, list, graph, glob, lsp, diagnostics, grep |
| **scout** | 网页搜索 + 下载 | fast | websearch, webfetch, browser, read_image |
| **mentor** | 架构/算法指导 | 可配置独立模型 | 无 |
| **verifier**（内部） | Goal 验收——只读核实 Worker 是否真正达成目标 | `verifierModelTier` 档位 | read, grep, glob, list |
| **compactor**（内部） | 上下文压缩——生成可恢复检查点 | `compactionModel` 档位 | 无（纯推理） |
| **memory-curator**（内部） | 维护 `.CodePapr/MEMORY.md`（交付 / 压缩前两个卡点） | `compactionModel` 档位 | 无（纯推理） |

主 Agent 通过 `task` 工具调度子代理。每个子代理拥有独立的 Session，只接收委派的任务描述，不受历史对话污染。主 Agent 的 TodoList 指令会提示它主动委派代码分析给 Explore、网页搜索给 Scout。

> Goal 自主循环的验收器（Verifier）是一个内置的只读子代理（工具白名单 read/grep/glob/list，可亲自核实 Worker 的改动），在高级设置中配置（`verifierModelTier` 可选快速/主模型/导师模型）。它是内部代理（`internal: true`），不经 `task` 工具暴露给主 Agent，仅供 GoalRunner 内部调用。主观目标（无 `exec:` 条件）默认使用导师模型验收，未配置导师模型时静默降级为主模型。

> 上下文压缩（Compactor）同样是内置内部代理（`internal: true`），零工具纯推理。v4 骨架引擎下它**只在二级摘要时被调用**：确定性骨架装不进预算后，对骨架文本做一次合并摘要（输入预瘦身，失败/未启用快速模型时降级为按行截断，绝不递归）。模型档位与参数复用压缩配置（`compactionModel` / `compactionTemperature` / `compactionMaxTokens`）。墙钟预算沿用子代理默认 20 分钟。

通过 `task` 启动的子代理默认最多运行 **20 分钟**。单次工具调用默认限时 270 秒，Worker 工具 IPC 默认限时 120 秒，先到的时限生效。需要授权的工具会暂停 IPC 计时，命令执行和图谱构建按各自的超时设置调整。

## Goal 自主循环

`/goal` 是控制命令（与 `/compact` 同级），启动 **Worker + Evaluator 双模型自主循环**，直到机器可验证的验收条件通过。

### 基本用法

```
/goal exec:npm test                          # npm test 退出码为 0
/goal exec:npm test match:"\d+ passed"       # 退出码 0 且 stdout 匹配正则
/goal exec:npm run lint && exec:npm test     # 复合条件，全部满足
/goal 修复 auth 测试 | exec:npm test          # 自然语言目标 + 验收条件
```

### 运作机制

1. **Worker**（主 Agent）执行一轮工作：规划、写代码、跑测试
2. **条件评估**：系统自动执行验收命令，获取客观结果（退出码 + stdout）
3. **Verifier**（内置只读子代理，read/grep/glob/list）读取 Worker 的执行记录并可亲自核实文件，检查是否伪造成功
4. **双保险判定**：条件函数判定 + Verifier 反伪造，两者都通过才算 SATISFIED；主观模式（无验收命令）要求 Verifier 判 SATISFIED 且完成度达标（一般 ≥0.9 / 宽松 ≥0.7），避免"有进展"被误判为"已完成"
5. 未达成 → 生成反馈（含真实验收输出）注入下一轮 → 继续循环

### 与 TodoList 的关系

- `todo`：Worker 内部的短期规划（可选）
- `goal`：用户设定的硬性验收目标（外循环）
- 两者正交，Worker 在 goal 循环内可自由使用 `todo` 管理自己的子步骤

### 限制参数（高级设置）

| 参数 | 默认 | 说明 |
|------|------|------|
| 最大迭代轮数 | 20 | 外循环最大轮数 |
| Verifier 模型 | 快速模型 | 可切换为主模型/导师模型；主观目标默认升级导师模型 |
| Verifier Token 上限 | 1000 | 单次回复最大 token |
| Verifier 温度 | 0.1 | 越低越确定 |

运行期间顶部显示 **GoalBanner** 状态条（轮次、Verifier 判定、耗时、停止按钮），随时可中断。状态持久化到 `.CodePapr/goal-state.md` 防上下文腐烂。

## 会话与任务清单

- 当前回合还在执行时，可以继续输入、添加附件并发送。每个会话最多排队 20 条，按提交顺序逐条发送。同一项目的队列合计最多 256 MiB，按文本的 UTF-16 长度和图片的 Base64 长度估算。超过上限时，文字和附件仍留在输入框中。
- 草稿、未发送的附件和待发队列只保存在内存中。切换会话时，原队列会等你回来。切换项目前请处理未发送的内容。
- 关闭主窗口或退出时，应用会先暂停待发队列。若还有未发送的消息或未保存的设置、项目规则、记忆文件及角色改动，可以选择**继续编辑**返回应用，在相应会话点**继续**恢复发送。选择**放弃并退出**会丢弃这些草稿。
- 批量清空时会先暂停队列并请你确认。如果此时当前回合已经结束，取消清空后需要手动点**继续**。
- 文本附件支持 UTF-8、带字节序标记的 UTF-16，以及常见的 GBK 和 GB18030 中文文本。无标记的 UTF-16 根据字节分布识别。有歧义时优先采用 UTF-8。每条消息最多附 20 个文本文件（每个 1,000,000 字节）和 8 张图片（每张 8 MiB）。
- 图片未保存时，消息会标出受影响的图片。它们在当前会话中仍可预览，重新打开后可能丢失。要保留原图，请先另存并在磁盘可写后重新添加。
- **暂停**保留当前回合，暂缓发送后续消息。停止当前回合、发送失败、代理提问或 `/goal` 未达成时，队列会自动暂停。回答问题或处理错误后，点**继续**恢复发送。可以逐条移除、清空队列，或点铅笔把带附件的消息取回编辑。此时输入框里原有的内容可点**恢复草稿**找回。
- 计划模式中，同一条消息的多道问题一起提交。只有明确的单选批准会显示**批准并开始执行**。多选、补充条件或多道问题的回复都只用于完善计划。
- 文件还在读取时，发送和重置暂不可用。点击**取消**可停止未完成的读取，已添加的附件仍保留。单次选择读取超过 30 秒会自动停止。执行 `/help`、`/compact` 等本地命令时，附件会留给下一条消息。
- 有内容的会话可归档，在同一项目的 **设置 → 通用 → 已归档会话** 中恢复。空会话可直接删除。
- Agent 可用 `todo` 创建本会话的任务清单。每次用户发言后最多创建一次，随后更新各项进度。`task` 用于把工作委派给子代理。

## 对话重置

先停止正在执行的回合。悬停在用户消息上，选择「重置到此点」并确认。对话回到发送这条消息**之前**，原文回到输入框。

重新打开项目时，请等待文件历史加载完成。如果提示代码重置不可用，可以选择「重新加载文件历史」再次读取已保存的检查点。

有检查点时可以选择**仅处理对话**，也可以预览并恢复快照覆盖的文件。忽略的文件保持不变。没有代码快照时只重置对话。输入 `/undo` 或选择**撤销重置**，先核对预览再确认。重置到计划回复时，上一个问题会重新打开，需要重新选择。

如果其他程序修改或锁住了文件，恢复可能在处理一部分文件后中断。此时对话保持原样。选择**查看备份**可检查操作前的项目状态。关闭占用文件的程序，另存中断后新增的改动，再选择**恢复备份**。也可以勾选保留当前文件并确认，移除这条恢复记录。恢复记录保存在当前项目中，可在重新打开后继续处理。

移动或复制项目时，请一并保留隐藏目录 `.CodePapr`。新建的撤销记录跟随项目，原项目和副本可以分别撤销。旧记录只有在能核对归属时才可使用。项目另存最近 20 条无法确认归属的旧记录，不占用当前项目的撤销名额。清空或永久删除会话也会移除该会话的撤销记录。

## 对话轮次导航

对话区域右侧中间有一个紧凑的**轮次指示条**，每条横线对应一个用户消息轮次：

- **悬停**指示条 → 自动展开轮次面板，列出所有对话轮次
- 每行显示 `#1` 轮次编号 + 用户输入的第一句话
- 当前可视轮次在指示条和面板中同步**高亮**
- **点击**面板内任意轮次 → 平滑滚动跳转到对应消息位置
- 鼠标移开指示条或面板即消失（200ms 延迟防误关）

适合长对话中快速定位之前的问题和上下文。

## 代码对比

在左侧展开 **Git 增量**，使用方向键切换「改动」「历史」「分支」，也可以按 Home 或 End 跳到首尾页签。各页签保留自己的滚动位置。

「改动」每次显示 24 个文件，初始勾选可见文件。开始填写提交说明或手动勾选后，刷新和加载更多不会自动选入额外的文件。请核对列表再点「提交所选」。提交只保存在本地，重命名文件会同时提交新旧路径。

展开「历史」中的提交能查看文件清单。清单每次显示 60 项，点击「加载更多」继续查看。历史读取失败时仍能查看本地改动，点击「重试」重新读取历史。

点击「与当前对比」查看该提交与当前工作区的差异，或点击「与上一次对比」查看该提交相对父提交的变化。初始提交没有父提交。左侧选择文件，右侧只读查看差异。对比使用 CodePapr 独立的版本记录。

### 在仓库的子目录工作

如果项目还没有 CodePapr 独立版本记录，Git 工具可读取上层仓库。状态、文件差异和暂存路径均以当前工作区为准。只提交暂存内容或选择全部提交时，上层仓库中其他目录的暂存内容会保留。分支切换、丢弃文件和回退需要项目自己的 CodePapr 版本记录。

### 检查点与暂存

自动检查点记录工作区磁盘上的版本。假如暂存后又编辑或删除了文件，Git 面板仍会保留先前暂存的版本，可继续选择只提交暂存内容。如果暂存版本和磁盘一致，该改动已进入检查点，面板就不会再显示差异。遇到文件被占用等读取错误时，检查点创建会中止。解除占用后请重试。

其他窗口正在创建或恢复检查点时，Git 面板会暂时保留上次的状态和提交草稿。等占用解除后刷新状态，再重试未完成的操作。提交等写操作不会自动重放。

CodePapr 的独立版本库会保留文件原始字节，包括混合换行。项目自己的 Git 仍按原有 `.gitattributes` 处理文件。旧版检查点若已转换过换行或其他内容，恢复时只能取回当时实际保存的字节。升级后可从当前磁盘文件重新创建检查点。

### 切换分支

Git 面板中的分支使用 CodePapr 独立的版本记录。从当前提交新建分支会保留暂存区和工作文件。切换到其他提交时，不冲突的本地改动会跟随到目标分支。如果切换会覆盖暂存、未提交、未跟踪或已忽略的文件，CodePapr 会中止操作。请先提交或移走有冲突的文件，再重试。

如果切换途中有文件被编辑或占用，CodePapr 会中止切换并尝试撤回已写入的文件。再次编辑过的内容会保留。若有文件无法自动还原，请先保存新改动，再根据提示里的路径和原提交编号逐个核对文件。切换分支不会替换上一次回退的备份。

### 丢弃改动

在 Git 面板选择「擦除本地改动」会将已跟踪文件恢复到最近提交，未跟踪文件保留。要删除某个未跟踪文件，展开它的差异并选择单文件丢弃。预览会分开列出将恢复和将删除的路径。若工作区在确认前变化，请重新加载并核对清单。操作前自动备份，随后可在面板中预览并撤销回退。

## 全局搜索

顶部工具栏搜索框支持**对话搜索**和**文件搜索**，通过 Tab 切换：

### 对话搜索

- 搜索当前会话所有消息，支持范围过滤：`全部 | 你 | AI`
- 每条结果显示角色标签、轮次编号、时间、匹配上下文（关键词高亮）
- `↑↓` 选择结果、`Enter` 跳转到消息、`Esc` 关闭面板

### 文件搜索

- **内容模式**：搜索工作区文件内部文本，调用 Tauri 后端遍历项目文件
- **文件名模式**：搜索文件路径和名称
- 每条结果展示文件名 + 行号 + 匹配行预览
- 点击结果 → 打开文件并在编辑器中跳转到对应行
- 搜索结果最多 50 条，超出时提示细化关键词
- 搜索面板**视口居中**弹出，300ms 防抖，仅在该 Tab 激活时才执行搜索

## 上下文压缩（v4 骨架引擎）

对话历史只保留「压缩检查点 + 最近回合」，更早的内容折叠为骨架。设计目标：任何入口的压缩行为一致、主压缩零 LLM 成本、长会话记忆新鲜度不再依赖手工刷新。

**触发**：唯一一条线——当前用量达到 `maxContextTokens`（模型输入窗口）× **90%**。没有轮数上限、没有软硬分层。压缩发生在：回合末自动评估、`/compact` 手动、mid-loop（模型轮首估算超限）、**Goal 循环每 5 个迭代**、以及 task 子代理（headless，见下）。

**压缩产物**（自旧到新）：
1. prior 摘要文本（上一次压缩的产物，原样带入块首）；
2. **骨架**：每个被压缩的回合两行——`问：`用户问题（截断 300 字）+ `答：`该回合最后一条可见结论（头 300 + 尾 100 字），附丢弃的工具调用次数注记；
3. 轮内折叠行（当最后一个超长回合也被折叠时，早期工具轮显示为 `[步骤 n] 工具名 —— 文本`）；
4. 最近 **5 个回合逐字**（含工具调用/结果；预算吃紧时按 4→3→2→1 降级，再吃紧则最后回合内部折叠，保最后 3 个工具轮组）；
5. pinned：**TodoList 权威清单**整块注入检查点正文尾部，跨压缩必存，永不参与摘要。

**二级摘要**：仅当以上确定性装配仍装不下时，调用一次 Compactor 把骨架合并成摘要（输入预瘦身，最老的行先丢）。Compactor 不可用或失败时按行截断降级。**不存在递归压缩**。

**压缩即记忆 epoch**：压缩前，记忆管家整理本次折叠中来源明确的项目问答（20 秒超时）。回合中断或工作区切换时会取消待提交的记忆写入。整理后刷新 Session Bootstrap，刷新失败时沿用旧 Bootstrap。压缩以单事务提交。

**子代理同引擎（headless）**：task 子代理的长执行同样在窗口 90% 触发同一骨架压缩，但只在内存里替换 log——不写 surface / archive、无 UI 检查点；internal 代理（compactor/verifier/curator）不接入，因此压缩链深度封顶为 1。子代理嵌套受 `SUBAGENT_MAX_DEPTH = 2` 限制，超限的 `task` 调用直接报错。

## 项目记忆（MEMORY.md + 记忆管家）

跨会话项目记忆就是工作区里的一个文件：**`.CodePapr/MEMORY.md`**（三节：用户偏好与约束 / 技术栈与环境约束 / 架构与业务已知事实）。它可读、可 diff、可进 git；记忆面板是它的编辑器。

**谁在写**：内置记忆管家（internal 子代理，零工具、fast 档）在后台维护。两个卡点：

| 卡点 | 时机 | 触发条件 |
| --- | --- | --- |
| 交付 | 回合结束 | 多信号门：显式记忆意图（记住 / 以后都 / please remember…）、持久禁令（不要再用 / never … again）、Agent 在最终答复里的「记忆候选：」提议，或本回合有验证成功的测试/构建命令。Ask 模式不触发；普通模态词（必须 / always…）不触发。另有「预算压力兜底」：文件达 90% 预算时无需信号也整理（见下） |
| 压缩前 | 回合末、`/compact`、Goal 或回合内压缩提交前 | 整理本次折叠中已标记为项目对话的原始问答，限时 20 秒 |

管家只看用户原话和助手最终文本。长消息在预算内优先保留明确的记忆请求、记忆候选或结尾结论。暂时失败后，管家可从仍存在的会话记录重试，包括重启之后。角色扮演内容、来源不明的旧对话和已有压缩摘要都留在会话里。管家输出完整文件或 `NO_CHANGE`。

**预算压力整理**（ADR-017）：文件用量达硬顶的 90%（约 3600 tokens 或 108 行）时，交付卡点切到 `consolidate`：合并重复/同族条目、精简冗长表述、删除过时或可即时探测的条目，并且必须压回目标线（≤3200 tokens / ≤100 行，超过直接拒写）。压缩前卡点在同样条件下也切整理模式。没有信号时也会跑这一次。整理未落盘且文件未变则节流：之后的回合不再因为「跑过测试」而重试；用户显式记住、持久禁令，或 Agent 的「记忆候选」可以破墙再试。成功落盘后若仍超压力线，下一回合再整理一次。

**机械兜底**：密钥自动脱敏；注入指令 / 危险命令 / 策略绕过的内容拒写；超过 120 行或约 4000 tokens 拒写。更新模式里「零新增且删除过半」视为洗记忆并拒写。整理模式允许删过半，但留下的文本必须仍对得上旧事实，整份改写成另一份记忆会拒写；同时整理输出超过目标线也拒写（列表 / 表格 / 段落统一计数，标题与表格分隔行除外）。保存时校验读取时的版本。遇到冲突，面板可重载，CLI 记忆管家会读取最新版并重试一次。**shell 路径**：Agent 的 `write / patch / diff` 直写被拒；`bash / exec` 在 macOS 由内核沙箱整树拦截，Windows/Linux 由命令前后比对兜底回滚（命令新建记忆文件只告警不删——无法区分瞬时读取失败，避免误删用户数据）——记忆文件只由管家与面板维护。

**Agent 不写记忆**：`memory_write / memory_search / memory_list / memory_forget` 已全部退役，Agent 直写 `.CodePapr/MEMORY.md` 会被拦截拒绝。Agent 发现值得长期记住的事实时，应在最终答复末尾另起一行以「记忆候选：」开头写明——交付门据此触发记忆管家校验归整（受控提议，不是裸写），你也能在对话与面板里确认或修正。

**注入**：每回合直读文件渲染 Session Bootstrap（不再冻结账本快照）。文件保存后**下一回合**立即生效——若文件变了，会话前缀重建一次（一次性缓存 miss），换「保存即生效」。

**迁移**：旧账本中已确认且有效的条目会去重并导出到 `MEMORY.md`。超出上限时，原条目保留在数据库中。已有的 `MEMORY.md` 会保留，旧版留下的超大文件可在记忆面板精简后保存。

**面板**：上下文检查器 → 记忆 Tab。可编辑或清空项目记忆，保存后下一回合生效。面板显示行数、令牌用量及记忆管家状态。

## 媒体与电脑操作

直接在 Agent 聊天中交代读图、生图、音频转写或朗读。读图使用当前多模态路由。生图和语音目前使用官方 OpenAI 配置，转写时提供工作区内的音频路径，结果留在聊天中。

在 Windows 或 macOS 上，请在聊天里说出要操作的应用。Agent 发起授权后，在系统弹窗确认。窗口授权最长 10 分钟，切换会话或停止运行会撤销。截图或控件名称可能发送给当前模型。

## 代码智能（lsp / list）

LLM 侧的代码智能由 `lsp` 工具与 `list`（目录树 + 逐文件轻量符号）承担。

**代码导航**支持 `goToDefinition`（定义）、`findReferences`（引用）、`hover`（悬停）、`documentSymbol`（文件大纲）、`workspaceSymbol`（工作区符号）、`goToImplementation`（实现）、`prepareCallHierarchy`（调用层级）、`incomingCalls`（入调用）和 `outgoingCalls`（出调用）。桌面端优先使用语言服务的结果，包括空结果。服务不可用时，部分操作可通过 AST 项目图查询，结果中的 `source` 和 `confidence` 标明来源和置信度。

导航参数的行、列均从 1 开始，列按 UTF-16 代码单元计算。离线项目图只返回一层直接调用。引用查询按直接引用者列出首个调用点，缺少精确位置时使用引用者的声明位置。默认包含目标声明，可传 `includeDeclaration: false` 隐藏。遇到同名符号时建议给出完整项目相对路径和列号。

`diagnostics` 默认只汇总当前工作区中已打开文件的诊断。指定 `relativePath` 可检查单个文件。如果提示诊断未就绪或已跳过，请稍后重试。写入完成后取消诊断，文件改动仍会保留。

使用 `lsp_edit` 重命名符号或应用代码动作时，如果任一目标文件与语言服务中的版本不一致，整批编辑会停止。请先核对编辑器与磁盘的内容，保存需要保留的改动，重新读取受影响文件后再试。

**项目结构**：`list` 浏览目录树并自动附带逐文件轻量符号（每个代码文件的顶层符号，AST 实现，无需 LSP）。

> `graph` 工具（full / lookup / dependency / impact / implementations / entrypoints / smart_context / dead_code / circular_deps / type_hierarchy / suggest_refactors / test_impact / generate_tests 等 14 个 action）对**主代理 LLM 软隐藏**——主代理用 `list` + `lsp` 完成结构与导航，跨模块依赖/影响分析委派给 Explore。`graph` 仍经白名单提供给 Explore 子代理，并供 UI 面板与 `lsp` 点查询的 AST 兜底后端使用。

## 项目级定制

### 项目规则

读取 `.CodePapr/AGENTS.md`，内容注入系统提示词（发给模型前会去掉未填的空占位）。打开工作区时若文件不存在，会写出默认约定并尽量填入检测到的验证命令；已有文件只填空着的验证行，空白文件视为关闭注入。适合写：项目约定、目录结构、禁止改动的范围、验证标准。子代理（含 Explore）继承同一份项目规则。

### 自定义子代理

在 `.CodePapr/agents/<name>.md` 中用 YAML frontmatter + 正文声明：

```yaml
---
description: 代码审查，定位风险并给出最小修复建议
mode: subagent
model: fast
temperature: 0.2
tools:
  read: true
  grep: true
---
你是 reviewer，一个只读代码审查子代理。
```

`mode` 取值：`subagent`（默认，可经 `task` 工具委派）、`all`（可委派 + 可用 `@name` 强制委派）、`primary`（仅能通过 `@name` 强制委派，**不会**出现在 `task` 工具的自发委派目录）。`@explore 查鉴权` 会要求主代理立刻用 `task` 委派；`@explore @scout 查登录和文档` 会要求同一回合并行委派。`@` 不会切换主代理身份或系统提示词。

未声明 `tools` 时继承子代理可用的全部工具；空的 `tools:` 块表示禁用全部工具（纯推理）。也支持一行写法：`tools: read, grep`。

`model` 可填 `fast`、`mentor` 或具体模型名。若 `mentor` 未单独配置 API Key，只有在 API 模式、接口格式和实际请求地址（Base URL）都与主模型相同时，才会沿用主模型的 API Key。使用其他网关时，请为 `mentor` 单独配置密钥。

### Skills

Skill 是主 Agent 的可复用操作手册，放在 `.CodePapr/skills/` 下，支持两种布局：

- 嵌套：`.CodePapr/skills/<name>/SKILL.md`
- 平铺：`.CodePapr/skills/<name>.md`

运行时不创建子代理，而是作为项目级上下文供模型按需选择。仅 name + description 注入稳定上下文，完整内容通过 `skill` 工具按需加载（上限 500KB）。默认包含 `search` Skill（搜索策略）。启用状态保存在 `.CodePapr/project.sqlite`。

**技能市场**：桌面端内置技能市场，从 GitHub（`zerone-agent/agent-use-skills`）拉取技能列表，支持一键安装到项目。已安装技能记录在 `.CodePapr/skills-lock.json` 中（listing id、实际写入的 Skill 路径、SHA-256）。插件包按子 Skill 目录登记，删除本地 Skill 时会从锁文件里剔除。

### 聊天命令（Slash Commands）

输入 `/` 即可弹出命令自动补全列表。

**主模型内置命令：** `/review` `/fix` `/test` `/explain` `/diagnose` `/refactor` `/doc` `/new` `/optimize` `/build` `/goal`

**快速模型内置命令：** `/search` `/lint` `/clean` `/commit` `/summary`

**本地命令** 包括 `/help`、`/commands`、`/compact` 和 `/undo`。其中 `/compact` 生成摘要时可能调用模型并消耗 Token。

### 自定义聊天命令

在 `.CodePapr/commands/<name>.md` 中声明提示词模板，即可注册为聊天框中的斜杠命令 `/<name>`。

#### 1. Frontmatter 配置与模板语法

```markdown
---
description: 命令简短描述（显示在 / 自动补全下拉框与 /help 中）
usage: 用法说明（如 /mycmd <参数>）
example: 示例（如 /mycmd 修复动画延迟）
model: fast
---
这里是 Prompt 模板正文，支持以下动态占位符：
- $ARGUMENTS  : 替换为用户在命令后输入的全部参数
- $1, $2 ...  : 替换为第 1、2 个位置参数
- @path       : 读取工作区内的文件，用代码块嵌入内容
- @$1         : 从第一个参数读取路径，含空格的路径在调用时加引号
- !`cmd`      : 运行简单命令并嵌入输出，不支持复合命令或管道
```

`model` 可省略，也可填 `fast`、`primary`、`mentor` 或具体模型 ID。如需委派，在头部另起一行写 `agent: Scout`，将 Scout 换成项目里已启用的子代理名。字段值后面请勿加行内注释。

模板中的指令从左到右展开一次。参数、文件内容和命令输出里的指令标记会保留为原文。Ask 模式可读取文件，遇到内联命令会跳过并提示。Plan 模式先针对修改类请求给出方案，仍保留该模式的工具权限。

#### 2. 实用场景示例

##### 示例 A：静态页面与动画/渲染逻辑诊断（纯前端/零 Git 风险）
适用于纯前端或静态展示项目（如包含 `index.html`、CSS、JS 的项目）：
```markdown
---
description: 诊断 index.html 页面结构与画面渲染逻辑
usage: /pagecheck [关注的问题或现象]
example: /pagecheck 检查动画和样式引用是否存在异常
model: fast
---
请帮我诊断当前静态项目的页面结构与画面逻辑。

### 页面入口 (@index.html)
@index.html

---
### 用户关注的问题
$ARGUMENTS

### 回答要求：
1. 检查 index.html 中引用的 CSS、JS 路径与标签结构。
2. 针对用户提出的画面渲染或交互问题给出客观分析与修复建议。
```

##### 示例 B：依赖与脚本架构分析
```markdown
---
description: 分析项目根目录 package.json 的依赖结构与脚本
usage: /depcheck [问题]
example: /depcheck 有哪些与构建或测试相关的脚本？
model: fast
---
请基于项目根配置回答用户的问题。

### 项目根配置 (package.json)
@package.json

---
### 用户问题与关注点
$ARGUMENTS
```

##### 示例 C：Git 工作区改动快速审查（安全只读执行）
```markdown
---
description: 检查当前工作区 Git 状态与 Diff 并做代码审查
usage: /gitcheck [重点关注方向]
model: fast
---
请审查当前工作区的改动：
当前状态：!`git status -s`
代码差异：
```diff
!`git diff HEAD`
```
审查关注点：$ARGUMENTS
```

#### 3. 创建与管理方式
- **方式一（界面操作，推荐）**：点击工具栏的 **项目配置（Project Config）** → 切换到 **Commands** 标签页 → 输入命令名称并点击 **新建命令**，在右侧 Monaco 编辑器中编辑保存。
- **方式二（文件操作）**：在工作区创建 `.CodePapr/commands/<name>.md` 文件，保存后即时生效。
- **验证与测试**：在聊天框输入 `/` 查看自动补全列表，或输入 `/help` 查看所有已注册的项目命令。若模板中引用的 `@path` 文件在项目中不存在，系统会自动给出读取回执，不会破坏项目文件。

## 外部路径权限

桌面端会检查读写、列目录及命令所涉及的项目外绝对路径。已授权的路径可复用，受保护的目录会直接拒绝。遇到权限请求时，可拒绝、允许单个已有文件，或允许目录和其子项。具体选项随操作和路径是否存在而变。

路径授权保存在本机的应用级允许列表中，可能影响其他项目后续的访问。只需访问单个文件时，优先选「允许此文件」。高风险命令的单次确认与路径授权独立，部分命令会被直接拦截。

## macOS 命令沙箱

> **仅 macOS 生效**：Windows / Linux 上目前**没有**对应的进程级沙箱实现——app 的 `network: false` / `local ≤ read` 收窄档对 bash/后端进程不构成实际约束（iframe 内 CSP 隔离不受影响）。检测到收窄档时 UI 调试日志会推告警；跨平台沙箱为独立立项。

macOS 上 `bash` 工具、Shell 会话与 app 后端进程都通过 `sandbox-exec` 沙箱运行：

- **可读**：系统目录（/bin、/usr、/System、/Library 等）、/opt/homebrew（Homebrew 工具）、PATH 中的目录、工作区、已授权的外部路径
- **可写**：工作区、临时目录、工具缓存目录（~/.npm、~/.cache、~/.cargo、~/.local、~/.nvm、~/.volta）、已授权的外部路径
- **始终禁止**（YOLO 模式也不例外）：~/.ssh、~/.gnupg、~/.config、~/.aws、~/.azure、~/.kube、~/.git、~/.CodePapr
- HOME 下的常见工具配置（.gitconfig、.npmrc 等）默认只读放行；其他 HOME 文件需要时通过外部授权放行
- **IPC**：放行 mach-lookup（`osascript` 等需要连接系统服务）、lsopen（`open` 启动 app/文件/URL 的专用操作）与 sysctl-read（`ps`/`pgrep` 读进程表）；各系统服务自带鉴权，文件与网络仍按上述规则约束

## Toast 通知

桌面端使用非阻塞 Toast 通知替代传统 alert：

- 四色：`info` / `success` / `warning` / `error`
- 默认 4.5 秒自动消失，`error` 类型默认 8 秒
- 最多同时显示 5 条，超出时丢弃最早的
- 当前已在文件附件拖拽等场景中使用

## 角色扮演

> **实验性功能**：默认关闭。需在 设置 → 通用 → 实验性功能 中勾选「角色」，工具栏才会出现角色入口。

角色系统可以创建、导入和激活 AI 角色，让 Agent 以特定人设与你对话。

**创建角色：** 点击工具栏角色按钮 → "新建角色"，填写：
- **基本信息**：名称、头像（上传图片）
- **人设字段**：描述（外貌/背景）、个性（说话风格/性格）、场景（初始情境）、开场白
- **示例对话**：用 `<START>` 分隔多组对话，定义角色的说话风格
- **高级**：系统提示词（追加指令）、标签、创作者、版本号

**导入角色卡：** 支持 PNG 角色卡（SillyTavern / CCv3 规范）和 JSON 文件导入。PNG 角色卡中的 JSON 数据以 tEXt/iTXt chunk 嵌入，头像也一并导入。

**导出角色卡：** 将角色导出为 PNG 角色卡，可跨工具使用。语音的可移植参数（语速、合成速度、合并句数、播放模式、语言）会写入 `extensions.codepapr.voice`；本机参考音频与微调模型文件不随卡片导出，导入后需重新上传参考音频才能开语音。

更换头像或参考音频后，点击「保存」才会更新角色。语音存储清理仅处理已确认删除的角色所留下的文件，并保留仍被使用的文件。

**启用角色：** 在角色编辑页点击「启用」。若有未保存的修改会先自动保存再启用。启用只作用于**当前会话**；列表里点角色名是进入编辑，不会切换启用。空会话中切换角色时，开场白会替换为新角色的开场白。打开角色面板时会选中当前会话已启用的角色。人设进入 Session Bootstrap（不进 ImmutablePrefix），切换角色不破坏 DeepSeek 系统前缀缓存。默认是「编码人设」：用角色口吻写代码、调用工具；可在角色面板改成「角色扮演」。Ask / Plan 模式下角色始终按「编码人设」注入，角色扮演格式仅在 Agent 模式生效。新会话默认不带角色。

**后台活动。** 在已保存角色的「后台活动」页单独开启。CodePapr 打开时，角色按设定间隔使用已配置的模型，自行决定活动或休息。可调整每日令牌上限（默认 10,000,000），并允许搜索和读取公开网页。展开一条活动日志，即可查看本轮目标、实际操作、来源、模型用量和停止原因。

会话归档和恢复会保留角色绑定。角色扮演的自动上下文与项目记忆隔离，CLI 续接已标记的角色扮演会话时也沿用这一范围。

**角色扮演格式约定（仅「角色扮演」模式）：**
- `*星号包裹*` → 动作/叙述/场景描写（不会被 TTS 朗读）
- 纯文本 → 角色对话（会被 TTS 朗读）
- `**加粗**` → 重读/强调（朗读时加重语气）
- `（括号）` → 语气提示如（低声）、（轻笑）（不会被朗读）

## 语音合成（TTS）

> **实验性功能**：默认关闭。需在 设置 → 通用 → 实验性功能 中勾选「语音」，主界面才会显示语音控件；且语音朗读依附于已启用的角色（需同时开启「角色」）。

语音系统基于 GPT-SoVITS 实现本地语音克隆，让角色用合成声音朗读对话。

**安装 GPT-SoVITS：** 首次点击 ChatPanel 上的 TTS 喇叭按钮，若未安装会自动弹出安装向导；或在角色编辑面板的 Voice Tab 中触发安装。安装流程自动执行：检查 Python → 克隆 GPT-SoVITS 仓库 → pip 安装依赖 → 下载预训练模型（约 2GB，使用 hf-mirror 源）→ 验证。需要本机已安装 Python 3.10+。

**为角色配置语音：**
1. 打开角色编辑面板（工具栏角色头像按钮）→ Voice Tab
2. 上传参考音频（3-10 秒，推荐 5 秒，干净人声，WAV/MP3/M4A/AAC，16kHz+）
3. 填写参考文本（音频中的原话，需逐字对应）
4. 选择参考音频语言和说话语言
5. 调整语速（50%-200%）、合成速度（4=极速 / 8=均衡 / 16=最高质量）、合并句数（1-5）
6. 点击"试听"按钮预览效果
7. 最后打开"启用语音输出"开关（缺参考音频或参考文本时无法开启）

**播放模式：** 角色面板 Voice Tab 提供四种模式，默认且推荐 `ws-batch`：通过持久 WebSocket 连接合成，每个请求携带一个 chunk（默认合并 3 句，可在「合并句数」中调 1-5），首字延迟约 1-2 秒。其余模式：`streamed-pipeline` / `streamed-pcm`（逐句 HTTP + PCM 直推播放）、`whole`（等全文合成完毕再播，首字最慢但整体最连贯）。

**播放控制：**
- 启用语音的角色在 AI 回复时会自动朗读
- 每条 AI 回复 hover 后会出现"重播"按钮，可重新朗读该条内容
- 取消当前 Agent 消息可停止正在进行的朗读
- ChatPanel 上的 TTS 喇叭按钮用于启动 GPT-SoVITS 服务或查看服务日志/状态

**GPU 预热：** 在 Apple Silicon Mac 上，首次启动 TTS 服务后，可在角色编辑面板的 Voice Tab 中手动点击"GPU 预热"按钮，提前编译 Metal kernel，避免首次合成卡顿 5-15 秒。

**语音微调：** 在角色编辑 → Voice Tab 中可"生成训练数据"（LLM 生成角色台词脚本并合成约 2 分钟训练语音），然后"开始微调"（后台训练，通常 30-60 分钟）。完成后可启用微调模型，音质更自然、合成更快。

## 给出有效任务

推荐写法：
> 修复 packages/@codepapr/ui 里预览关闭后后台进程未停止的问题。先找当前预览会话和后台进程的绑定逻辑，再做最小修改。

不够好：
> 帮我修一下预览。

## 典型工作流

### 1. 先理解再执行
1. Ask：解释系统结构、定位模块
2. Plan：输出任务清单和验证方案
3. Agent：按清单实施

### 2. 直接修复问题
直接在 Agent 模式给出明确目标和影响文件范围。

### 3. 生成数据可视化
切换 App 模式，让 Agent 探索数据并生成交互式应用——适合数据库分析、关系图、仪表盘等场景。

### 4. 对话重置回退
需要重做某轮时，在该轮的用户消息上点击「重置到此点」，核对是否有代码快照，再确认并修改输入。

## 数据位置

| 路径 | 作用 |
| --- | --- |
| `~/.codepapr/codepapr.sqlite` | 全局设置、模型配置、外部路径授权 |
| `<workspace>/.CodePapr/project.sqlite` | 项目状态、会话消息和缓存 |
| `<workspace>/.CodePapr/chat-images/` | 会话引用的图片 |
| `<workspace>/.CodePapr/git/` | CodePapr 独立的版本记录和检查点 |
| `<workspace>/.CodePapr/MEMORY.md` | 跨会话项目记忆 |
| `<workspace>/.CodePapr/skills/`、`agents/`、`commands/` | 项目技能、子代理和命令 |
| `<workspace>/.CodePapr/apps/<appId>/` | 项目应用和该项目的应用私有文件 |
| `~/.codepapr/apps/<appId>/` | 全局安装的应用 |
| `~/.codepapr/voices` | 角色参考音频文件 |
| `~/.codepapr/gpt-sovits` | GPT-SoVITS 安装与模型 |

**模型凭据**。桌面和独立宿主共用 Stronghold 密钥库。模型 API Key 存在本机应用数据目录的 `com.codepapr.desktop/` 下。Windows 默认在 `%LOCALAPPDATA%`，macOS 在 `~/Library/Application Support/`，Linux 在 `$XDG_DATA_HOME` 或 `~/.local/share/`。设置 `CODEPAPR_SETTINGS_VAULT_DIR` 可指定密钥库目录。请保护好 `vault.hold`、`vault.key`、`salt.txt` 及设置数据库。自定义请求头等设置也可能包含敏感信息。

**应用数据**。`papr.db` 和收件箱使用当前安装目录中的 `db.sqlite`，多个项目使用同一个全局副本时共享该库。`papr.fs` 在打开项目时使用 `<workspace>/.CodePapr/apps/<appId>/data/`，即使应用全局安装也是如此。未打开项目时使用全局副本的 `data/`。只有数据而没有 `manifest.json` 的项目目录不会遮住全局应用。

## CLI 与独立宿主

`codepapr-cli run` 按普通文本发送提示，不会展开桌面聊天框的斜杠命令或项目模板。

`codepapr-cli chat` 支持单次提问和交互式对话，使用固定工具和 Agent 模式，`chat --json` 仅输出 `response` 和 `user` 两个字段。自动化任务请使用 `codepapr-cli run`，它与桌面共用 Node Agent 运行时和 Rust 工具宿主，支持工作模式、权限策略、事件记录和结果文件。

管道输入请使用 UTF-8。没有提示词且管道为空时，`chat` 以退出码 1 结束。读取失败时也会停止，防止只发送了指令却漏掉正文。`run` 优先使用显式提示词，未给出时才读管道。`chat --raw` 输出逐帧 JSON，与 `--json` 同时使用会返回参数错误 2。

`fs read` 重定向到文件时保留读取结果原来的末尾换行。仍须注意字节上限和按行读取的截断提示。`status` 与 `git status` 遇到工作区快照忙时返回 1，`--json` 仍提供结构化结果。等其他窗口完成后重试。

### 前置构建

```bash
cargo build --locked -p codepapr-cli -p codepapr-server
npm run build:sidecar -w @codepapr/ui
```

### 连接宿主

- 默认情况下，CLI 启动子进程并使用标准输入输出。桌面端则在 `127.0.0.1` 自动分配端口，通过管道传递临时令牌。系统临时目录中的 `codepapr-server-<桌面进程 ID>.port` 只记录端口，启动后即清理。
- 如需独立宿主，在仓库根目录运行 `./target/debug/codepapr-server --port 0`。标准错误输出实际监听地址和令牌文件路径。默认令牌文件为系统临时目录下的 `codepapr-server-<宿主进程 ID>.auth`。用 `--port-file <路径>` 时，端口写入指定文件，自动生成的令牌写入同名文件加 `.auth` 后缀。也可用 `--auth-token-file` 指定已有令牌文件。
- 在客户端终端设置 `CODEPAPR_SERVER_URL=127.0.0.1:<实际端口>`（不含协议前缀），**同时将 `CODEPAPR_AUTH_TOKEN` 设为令牌文件的内容**。CLI 可用 `--server` 和 `--auth-token` 覆盖这两个变量。只支持本机回环连接。具体命令见[安装指南](SETUP.md)。
- 每个 TCP 连接有独立的 Agent 运行时，MCP 确认只交给发起请求的连接。多个客户端可连接同一宿主，并行任务请使用不同会话 ID，避免同时修改相同文件。

### 运行示例

在仓库根目录运行，替换项目路径。示例使用已保存的模型配置。

```bash
./target/debug/codepapr-cli -C /path/to/workspace run \
  --mode agent --timeout-ms 300000 \
  --events-jsonl ./run.jsonl --result-json ./out.json \
  "为 src/util.ts 补单元测试"
```

`-p`、`-m`、`--base-url` 分别指定提供商、模型和接口地址。只有提供商和接口地址匹配时，才复用已保存的密钥。官方地址还可使用 `DEEPSEEK_API_KEY`、`OPENAI_API_KEY` 或 `ANTHROPIC_API_KEY`。自定义网关请保存独立配置。

### 退出码

| 码 | 含义 |
|---|---|
| 0 | 正常结束（exitReason=completed） |
| 1 | 配置、运行时、会话恢复或写入、输出文件等错误 |
| 2 | 达到 `--timeout-ms` 指定的运行时限 |
| 3 | 权限请求未获批准。之前已完成的操作不会自动回滚 |
| 130 | 按 Ctrl+C 中断 |

### 主要 flag

- `--mode ask|plan|agent` 默认为 `agent`。桌面专用的 App 模式不可用。`--tools-preset default|minimal` 覆盖已保存的工具面设置。
- `--permission allowlist.json` 只批准符合规则的权限请求，包括外部路径和需确认的命令。文件为 JSON 数组，每条规则至少包含 `tool`、`operation`、`pathGlob`、`pathContains` 中的一项，同一规则内各字段须全部匹配。未命中时默认拒绝。`--yolo` 自动同意请求。宿主已允许的路径可能不再触发请求。
- Plan 下，默认跳过 `question` 并记录 `question.skipped`。`--question-auto` 自动选择首个选项，`--question-answers answers.json` 优先使用问题文本到答案的 JSON 映射，并开启自动回答。
- `--session-id <id>` 在同一项目中续聊，成功完成后保存历史。若另一进程抢先保存，当前任务以退出码 1 报告冲突并保留先前写入的记录。省略此参数时使用临时会话。
- `--events-jsonl` 追加事件，`--result-json` 写入结果。日志可能包含命令、参数、模型输出和项目内容，请妥善保管。 如果旧日志末行没有换行，追加前会校验该行。内容损坏或末行超过 32 MiB 时保留原文件，请换新路径。

### 事件行协议（`--events-jsonl`，v1）

每行一个 JSON 对象，公共字段 `{"v":1,"ts":<epoch ms>,"sessionId":"...","type":...}`：

| type | 附加字段 |
|---|---|
| `run.start` | `mode,model,provider,workspace,tools` |
| `message.restart` | `attempt,maxRetries` |
| `tool.start` | `toolCallId,toolName,arguments` |
| `tool.end` | `toolCallId,toolName,success,errorPreview?,outputPreview?`（截断 2048 字符） |
| `message.delta` | `channel,delta`，频道为 `content` 或 `reasoning` |
| `message.end` | `round,hasToolCalls,contentChars` |
| `permission` | `kind,operation,toolName,path,command,reason,approved` |
| `harness` | `name,payload`，例如 `question.answered`、`tool.unsupported`、`todo.updated` |
| `session.persistence` | `status`，仅限指定会话 ID 的运行 |
| `error` | `error` |
| `run.end` | `exitReason,exitCode` |

### 结果文档（`--result-json`）

```json
{
  "v": 1, "sessionId": "...", "mode": "agent", "model": "...", "provider": "...",
  "workspace": "...", "finalText": "...",
  "toolCalls": [{ "name": "read", "ok": true, "ms": 8 }],
  "usage": { "newInputTokens": 0, "cacheReadTokens": 0, "outputTokens": 0 },
  "exitReason": "completed"
}
```

使用 `--session-id` 时可查看 `sessionPersistence.status`，值包括 `saved`、`conflict`、`restore-failed`、`write-failed` 和 `not-attempted`。

### 无界面运行的限制

`run` 不提供桌面浏览器、电脑操作、App 管理与推送、`graph` 或 `task` 委派。可通过 `diagnostics` 检查单个文件或已打开的文件，项目级 `project: true` 不可用。`todo` 清单保存在本次运行的内存中。

### 冒烟验证

```bash
npm run harness:smoke   # 使用模拟模型验证运行、权限、超时和会话行为
```

## 常见问题

### 启动后提示没有 API key
在 **设置 → LLM** 检查主模型的提供商、接口地址和密钥，测试连接并保存。CLI 连接自定义网关时，请确认配置匹配该地址。`CODEPAPR_AUTH_TOKEN` 只用于本机宿主认证。

### 改完代码后测试还是旧结果
重新 build 受影响包再跑验证。不少包通过 dist 入口参与测试。

### Agent 遇到 vite/tsc/eslint 错误
优先当作依赖未安装或本地包未构建处理。
