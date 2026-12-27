# User Manual

## Quick Start

Have a local project and a model provider ready. For a source build, follow the [README](../README.md) to install the dependencies and Rust desktop toolchain, then run `npm run debug` from the repository root.

1. On first launch, enter a DeepSeek API key, select a model and click **Save & start**. Choose **Set up OpenAI, Claude or a local model** to open **Settings → LLM**, or skip setup and configure it later.
2. Open a project folder to load its sessions and project settings.
3. Choose Ask, Plan, Agent or App and send your task.

## Four Working Modes

| Mode | Best For | Behavior |
|------|------|------|
| **Ask** | Explanations and analysis | Read files, Git status, diffs and history |
| **Plan** | Breaking down complex tasks | Ask questions with `question`, edit files and run commands |
| **Agent** | Bug fixes, feature implementation | Autonomous execution: search → modify → verify |
| **App** | Data visualization, interactive apps | Instantly generates interactive apps; supports Papr SDK (`window.papr`) for Agent/storage/HTTP/filesystem |

Choose **Ask** for a proposal or review without edits. It blocks `write`, `edit`, `patch`, `bash` and other mutating tools. The only allowed `git` actions are `status`, `diff` and `log`. **Plan** allows writes and may proceed without asking for confirmation.

## Papr App Development

Papr is CodePapr's application runtime. AI-generated apps run directly in the desktop client, using the SDK to call CodePapr capabilities.

### .papr Format

A project app lives in `.CodePapr/apps/<appId>/`. Using `papr.db` creates `db.sqlite` in the installation directory.

```
.CodePapr/apps/my-app/
├── manifest.json     ← Metadata + permissions + agents
├── index.html        ← Shell (link CSS + module entry)
├── css/theme.css
├── js/main.js        ← ES module entry
├── js/db.js / ui.js / agent.js / api.js  ← Split by responsibility
└── db.sqlite         ← papr.db data (created at runtime)
```

manifest.json example:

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
    "systemPrompt": "You are a task assistant",
    "tools": ["read", "websearch"],
    "maxToolRounds": 20
  }]
}
```

### Papr SDK API

`window.papr` is auto-injected into the HTML — no manual import needed:

```javascript
// Each installation has its own database. Workspaces share a global installation's database.
await papr.db.set('theme', 'dark');
const theme = await papr.db.get('theme');

// AI Agent invocation (with progress callback)
const run = papr.agent.run(
  { agent: 'assistant', task: 'Analyze the data' },
  (event) => { console.log(event.type); }
);
const result = await run;
// → { content: "...", steps: [{name:'read', status:'success'}, ...] }

// HTTP requests
const data = await papr.http.get('https://api.example.com/data');
const updated = await papr.http.request({
  method: 'PUT',
  url: 'https://api.example.com/item',
  headers: { Authorization: 'Bearer …', 'Content-Type': 'application/json' },
  body: JSON.stringify({ ok: true }),
});

// File I/O (restricted to the app data directory; writeFile auto-creates parent dirs; use encoding: 'base64' for binary)
await papr.fs.writeFile('config.json', JSON.stringify(config));
await papr.fs.writeFile('icon.png', pngBase64, { encoding: 'base64' });
const exists = await papr.fs.exists('icon.png');
const files = await papr.fs.list();

// Receive pushes from the coding Agent (app_publish tool → papr://event)
const off = papr.events.on('cards', (evt) => {
  // evt: { channel, seq, ts, payload }
  applyToBoard(evt.payload);
});
// On startup, replay history first (last 200 events kept), then listen live
const history = await papr.db.get('inbox:cards');
```

**How `papr.agent.run` works**

- The `model` option overrides `agents[].model` in the manifest. Omit both to use the App Agent default. Choose `primary`, `fast`, or `mentor`. A disabled or unnamed fast or mentor profile falls back to primary. An explicit model ID must match exactly one enabled profile. Unknown or ambiguous IDs return `MODEL_ERROR`.
- The tool round limit is the lowest of the manifest's `agents[].maxToolRounds` if set, the App Agent limit (50 by default), and the global limit. Search counts toward the same limit as other tools.
- The **idle timeout** is the greater of 300 seconds and the current tool IPC timeout plus 30 seconds. Progress resets the timer. Waiting for approval pauses it. With default settings, a `bash` command requesting 600 seconds gets a 645-second idle window. The usual limit returns when the command finishes.
- To cancel, call `await papr.agent.cancel(run.reqId)` from the stop button's handler. After cancellation, the original `await run` throws an error with `code` set to `CANCELLED`. If the run has already ended, the cancel call fails with `NOT_FOUND`.
- The agent reads the latest project memory only when the manifest sets `inheritContext.projectMemory` to `true` and current settings allow it. Switching workspaces ends the request. You can retry in the current workspace.

### Creating Apps

Switch to **App mode** and describe the app you want in natural language. The Agent uses `write` / `edit` / `patch` to put `manifest.json`, a shell `index.html`, and `css/` + `js/` in `.CodePapr/apps/<appId>/`, then calls `app_render({ appId })` to open it. `app_render` only mounts an app already on disk; it does not write files. Call it again after edits to refresh (you can still export a zip from the dock).

### Agent Push (app_publish + inbox)

For "Agent works, App displays" scenarios — kanban boards, progress panels, artifact galleries — use the `app_publish` tool:

1. **The app declares a channel contract** — add `inbox` to `manifest.json` when the coding Agent should push (this is opt-in: the contract is copied into Agent session context; self-refreshing tickers/clocks must not declare it):

```json
{
  "spec": "papr/0.1",
  "name": "Team Kanban",
  "kind": "plugin",
  "inbox": {
    "cards": {
      "description": "Kanban card operations",
      "example": { "op": "add", "card": { "title": "Fix login", "column": "todo" } }
    }
  }
}
```

2. **The app subscribes** — `papr.events.on('cards', cb)` receives live events; on startup, replay history with `papr.db.get('inbox:cards')` (an array of `{seq, ts, payload}`, last 200 kept).
3. **Publish from the Agent.** Call `app_publish({ appId, channel, payload })` in Agent, Plan or App mode. Use the channels and examples for enabled plugins in the session context. If the target is missing, use `app_list` to check available apps, status and `inbox` channels.

Properties:

- **Persistent + live dual channel**: each event is atomically appended to the app's `db.sqlite` (concurrency-safe, no lost events); if the app is mounted it is also delivered live via `papr://event`. When unmounted, the event additionally enters a short (~30s) live queue (`queued`) so an app that mounts moments later (e.g. auto-revealed by the publish) still receives it live; later opens replay history from the db. Live events can overlap with replay — apps should dedupe by `seq`.
- **Session catalog**: only enabled plugins that declared `inbox` (plus fullscreen apps that declared inbox) are copied into session context; examples are truncated so the catalog stays small
- **Contract validation**: pushing to an undeclared channel is rejected with the list of valid channels and their descriptions, letting the Agent self-correct.
- `inbox:*` keys are written only by `app_publish` — the app side is read-only. `payload` is capped at 256KB.
- Sub-agents can use `app_publish` by default (custom sub-agents may add/remove it via their `tools` whitelist). It is disabled in read-only Ask mode.

### Permissions (two-axis model)

App access is declared by two orthogonal axes in the manifest:

| Axis | Value | Capability |
|---|---|---|
| `local` | `none` | Pure compute; only `papr.db` / `papr.fs` (app-owned sandbox, always available) |
| `local` | `read` | + read project files (Agent read tools: read/grep/list/lsp/diagnostics, etc.) |
| `local` | `write` | + modify project files and execute commands (Agent write/edit/patch/bash, writing project files directly) |
| `network` | `true` | Allows `papr.http`, web search and MCP tools. Stdio MCP servers also require at least `local: "read"` |
| `network` | `false` | Disables those capabilities and restricts external resources in the iframe |

A backend requires `command`, `port` and at least read access. Plugins cannot declare a backend or `local: "write"`. Process sandboxing is available only on macOS. Run only trusted backends and commands on Windows and Linux.

- The legacy `level` field (0-3) still works: 0→`{none,off}`, 1→`{read,off}`, 2→`{read,on}`, 3→`{write,on}`

Declare tools in `agents[].tools`. The built-in `local_time_now` needs no file access. Read access allows `read`, `grep`, `list`, `lsp`, `diagnostics`, `read_image` and `skill_load`. Write access adds `write`, `edit`, `patch` and `bash`. Network access enables `websearch` and `webfetch`. App Agents ignore legacy `todo` declarations.

**Settings → App** supplies defaults for apps that omit their access profile. Per-app overrides can narrow access. Saving a change to effective permissions stops the managed backend and attempts to restart it with the new permissions. With `local: "none"`, the backend stays stopped.

### Application Management Panel

In the **Apps** panel, click to select an item and double-click or choose **Open**. Opening an app starts its backend if needed. For a plugin, choose **Pin** or **Hide**. The panel also supports starting, stopping, deleting and exporting apps.

When two installations share an `appId`, the project copy takes precedence in that workspace. Deleting an app removes that copy and its data. Deleting a global copy affects other projects that use it. To retain data, uninstall from the marketplace with **Keep app data (papr.db)** selected. Exported ZIPs omit `db.sqlite` and `data/`.

### App tools

With the default tool profile, all modes can use `app_list` for discovery. Every mode except Ask can publish with `app_publish`. Only App mode offers `app_render`, `app_start`, `app_stop` and `app_delete` to mount, start, stop and delete apps.

## Configuration

**Settings** has nine tabs.

- **General** and **Appearance** cover language, tool profiles, archived sessions, themes and accent colors.
- **LLM** lets you add or edit profiles, test a connection and assign the primary, fast and mentor models. After editing a profile, click **Save** in the Settings window.
- **Search** and **MCP** configure SearXNG, MCP servers and the tools available to the Agent.
- **Sub-Agents** and **LSP** configure Explore, Scout and Mentor, and enable language servers by language.
- **Advanced** and **App** cover compaction, Goal, the project graph, plugin visibility and app permissions.

For the official OpenAI endpoint, open **LLM → Edit Profile → Quick Template Preset** and choose the [GPT‑6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra) or [GPT‑6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) Responses template. Astra always reasons and defaults to `medium` when you turn off custom effort. CodePapr maps legacy Astra values `none` and `minimal` to `low`, and Chat Completions `max` to `xhigh`. See [OpenAI reasoning effort](https://developers.openai.com/api/docs/guides/reasoning#reasoning-effort). Luna uses `none` for Chat Completions with tools. Choose Responses to combine reasoning with tools. Templates keep the default context budget and leave role assignments unchanged.

If an older DeepSeek setup stored only a non-official endpoint, CodePapr keeps its address and credentials in an inactive custom profile called **Legacy address (review)**. Check the endpoint, model and key before assigning roles to it. Select another primary model before deleting its profile. Confirming deletion of an active Fast or Mentor profile disables the affected roles. Choose a replacement and enable each role again.

Resetting permissions in **App** affects the current project only. Other projects and global defaults stay unchanged. Review the result before confirming, as a reset can lift existing restrictions.

For connection failures, temporary rate limits or an unavailable service, the default is up to six attempts including the initial request. The waits are 1, 2, 4, 8 and 16 seconds. On HTTP 429 or 503, a longer valid `Retry-After` takes precedence. A wait above 30 seconds stops automatic retries and displays an error. An interrupted stream that has already started uses a separate reconnection policy.

A failed save leaves your edits in the window with an error message. If app permissions were saved separately, retry the remaining changes. If existing settings could not be loaded, retry loading before saving. Configure voices in the character panel.

Under **General**, the Default tool profile follows the selected mode. Minimal offers only `read`, `edit`, `write`, `grep`, `bash`, `websearch` and `webfetch`, subject to mode restrictions. It omits MCP and App tools. The `bash` tool can still run commands. Changes apply to the next message. The CLI equivalent is `codepapr-cli run --tools-preset minimal`.

## Built-in Sub-Agents

| Agent | Purpose | Model | Tools |
|-------|------|------|------|
| **explore** | Read-only code analysis | fast | read, read_image, list, graph, glob, lsp, diagnostics, grep |
| **scout** | Web search + download | fast | websearch, webfetch, browser, read_image |
| **mentor** | Architecture/algorithm guidance | Configurable independent model | None |
| **verifier** *(internal)* | Goal acceptance — read-only audit of the Worker's work | `verifierModelTier` tier | read, grep, glob, list |
| **compactor** *(internal)* | Context compaction — recoverable checkpoint generation | `compactionModel` tier | None (pure reasoning) |
| **memory-curator** *(internal)* | Maintains `.CodePapr/MEMORY.md` at turn delivery / pre-compaction | `compactionModel` tier | None (pure reasoning) |

The main Agent dispatches sub-agents via the `task` tool. Each sub-agent has an independent Session and only receives the delegated task description, free from history pollution. The main Agent's TodoList instructions encourage it to proactively delegate code analysis to Explore and web search to Scout.

> The Goal autonomous loop's verifier is a built-in read-only sub-agent (tools whitelist: read/grep/glob/list — it can independently verify the Worker's changes), configured in Advanced settings (`verifierModelTier`: fast, primary, or mentor). It is an internal agent (`internal: true`), never exposed to the main Agent via the `task` tool, and only invoked internally by GoalRunner. Subjective goals (no `exec:` condition) default to the mentor model, silently falling back to the primary model when no mentor is configured.

> Context compaction (Compactor) is likewise a built-in internal agent (`internal: true`) with zero tools — pure reasoning, since the compaction input (transcript) already contains all facts. It is invoked directly by the runtime compaction pipeline (between-turn and mid-loop compaction), never exposed via the `task` tool; model tier and parameters reuse the compaction settings (`compactionModel` / `compactionTemperature` / `compactionMaxTokens`; when the fast tier is selected but the fast model is disabled, the LLM call is skipped in favor of rule-based fallback). The wall-clock budget keeps the sub-agent default of 20 minutes.

Sub-agents started through `task` have a **20-minute** overall time limit by default. Ordinary tool calls have a 270-second limit and Worker tool IPC has a 120-second limit. The first deadline reached takes effect. Waiting for approval pauses the IPC timer. Commands and graph builds adjust the IPC limit to reflect their own timeout settings.

## Sessions and task lists

- You can send follow-ups with attachments while a turn is running. Each session queues up to 20 messages in order. All queues in a project share an estimated 256 MiB limit, based on UTF-16 text and Base64 image sizes. When a message would exceed either limit, its text and attachments stay in the input.
- Drafts, unsent attachments and queues live in memory. Switching sessions leaves the original queue waiting for your return. Finish pending work before changing projects.
- Closing the main window or quitting pauses the queues. For unsent messages or unsaved edits to settings, project rules, project memory or characters, choose **Keep editing** to return to the app. Choose **Resume** in the relevant session to continue sending. **Discard and quit** discards these drafts.
- Clearing multiple entries pauses the queue for confirmation. If the current turn ends while you decide, choose **Resume** after canceling.
- Text attachments support UTF-8, UTF-16 with a byte order mark, and common GBK and GB18030 files. Unmarked UTF-16 detection uses byte patterns. Ambiguous text defaults to UTF-8. Each message accepts up to 20 text files of 1,000,000 bytes each and 8 images of 8 MiB each.
- If an image fails to save, the message marks it as unsaved. Its preview may disappear when you reopen the session. Keep a local copy and attach it again once the disk is writable.
- **Pause** holds follow-ups while the current turn runs. Stopping a turn, a failed send, a question from the agent or an unfinished `/goal` also pauses the queue. Choose **Resume** after answering or resolving the issue. Remove individual messages, clear the queue, or use the pencil to move an entry and its attachments back to the input. **Restore draft** brings back the text and files that were in the input.
- In Plan mode, answer all questions in a message together. An explicit single choice shows **Approve and start execution** before you send. Multiple selections, notes and answers to several questions only refine the plan.
- Send and reset wait until file reads finish. **Cancel** stops pending reads and keeps attachments that already loaded. A selection times out after 30 seconds. Local commands such as `/help` and `/compact` leave attachments ready for your next message.
- Archive a conversation and restore it in the same project under **Settings → General → Archived sessions**. Empty sessions can be deleted directly.
- The Agent can create a session task list with `todo` once per user turn and update its progress afterwards. The `task` tool delegates work to sub-agents.

## Conversation Reset

Stop any running turn. Hover over a user message, choose **Reset to here** and confirm. The conversation returns to the point **before** that message was sent, and its text returns to the input box.

After reopening a project, wait for file history to load before resetting. If the history is unavailable, choose **Retry file history** to read the saved checkpoints again.

If a checkpoint exists, preview the affected files or select **Conversation only**. Ignored files stay unchanged. Without a code snapshot, only the conversation resets. Enter `/undo` or choose **Undo reset**, review the preview and confirm. Resetting to a plan reply reopens the question and requires a new choice.

A file lock or an edit by another program may interrupt a restore after some files have changed. The conversation stays intact. Choose **Review backup** to inspect the project as it was before the operation. Release any locks, save a separate copy of later edits, then choose **Restore backup**. You can also check **Keep current files** and confirm to remove this recovery entry. The project keeps the recovery entry across restarts.

Include the hidden `.CodePapr` folder when moving or copying a project. New undo records travel with the project, and the original and its copy can be restored independently. Older records are available only when CodePapr can verify which project they belong to. It keeps up to 20 unverified records separately without reducing the current project's undo capacity. Clearing or permanently deleting a session also removes its undo records.

## Round Navigation Indicator

A compact **round indicator bar** sits on the right-middle edge of the chat area. Each horizontal tick represents a user message round:

- **Hover** the bar → round panel opens automatically, listing all conversation rounds
- Each row shows `#1` round number + the user's first sentence
- The currently visible round is **highlighted** in both the indicator bar and panel
- **Click** any round in the panel → smooth-scroll to that message
- Panel disappears when mouse leaves the bar or panel (200ms delay prevents accidental closing)

Ideal for quickly jumping between questions and context in long conversations.

## Code Comparison

Expand **Git Delta** on the left. Use the arrow keys to switch between **Changes**, **History** and **Branch**. Home and End select the first and last tabs. Each tab keeps its own scroll position.

**Changes** shows 24 files at a time and initially selects visible files. Once you start writing the commit message or adjust the selection, refreshing or loading more files leaves additional paths unchecked. Review the list and choose **Commit Selected** to create a local commit. A rename includes both paths.

Expand a commit in **History** to see up to 60 files at a time. Choose **Load more** to continue. If history fails to load, local changes stay accessible. Choose **Retry** to read the history again.

**Compare with current** shows changes between that commit and the working tree. **Compare with previous** compares the commit with its parent and is unavailable for the initial commit. Select a file on the left to view its read-only diff. These comparisons use CodePapr’s own version history.

### Working in a repository subdirectory

Before CodePapr initializes its own version history, Git tools can discover an enclosing repository. Status entries, file differences and staging paths are scoped to the open workspace. Both staged-only commits and **Commit all** leave staged changes in other directories intact. Switching branches, discarding files and rolling back require CodePapr’s own version history for the project.

### Checkpoints and staged changes

An automatic checkpoint records the files on disk. If you edit or delete a file after staging it, the Git panel keeps the staged version for a staged-only commit. If the staged version matches the file on disk, that change is already in the checkpoint and no longer appears as a difference. A read error stops checkpoint creation. If another application locked a file, release the lock and try again.

While another window creates or restores a checkpoint, the Git panel retains the last status and commit draft. Refresh after the operation finishes, then retry any unfinished action. Writes such as commits are never replayed automatically.

CodePapr’s version history preserves the original file bytes, including mixed line endings. Your project’s Git repository still follows its own `.gitattributes`. An older checkpoint that normalized line endings or other content can only restore the bytes it actually stored. After upgrading, create a fresh checkpoint from the files on disk.

### Switching branches

Branches in the Git panel use CodePapr’s own version history. Creating a branch at the current commit keeps both staged changes and working files. When switching to a different commit, local changes carry over if they do not conflict. CodePapr stops if the switch would overwrite staged changes, other edits, untracked files or ignored files. Commit or move the affected files before trying again.

If an edit or a file lock interrupts a switch, CodePapr tries to undo the files it has already written. It keeps edits made after those writes. If automatic recovery is incomplete, save your edits first, then check the paths and original commit ID in the error message. Switching branches keeps your previous restore backup.

### Discarding changes

**Discard Local Changes** restores tracked files to the latest commit and leaves untracked files alone. To remove one untracked file, open its diff and choose **Discard file**. The preview lists restorations and deletions separately. If the workspace changes before confirmation, reload the preview and review the paths again. CodePapr takes a backup first. Choose **Undo rollback** to preview and undo the operation.

## Global Search

The toolbar search box supports **conversation search** and **file search**, switched via tabs:

### Conversation Search

- Search all messages in the current session with scope filter: `All | You | AI`
- Each result shows role badge, round number, relative time, and match context (keyword highlighted)
- `↑↓` to navigate, `Enter` to jump to message, `Esc` to close

### File Search

- **Content mode**: Search file contents in the workspace using the Tauri backend to walk project files
- **Filename mode**: Search file paths and names
- Each result shows filename + line number + matching line preview
- Click a result → open the file and jump to the line in the editor
- Search results capped at 50; refine your query if truncated
- Panel is **horizontally centered** in the viewport, 300ms debounced, only runs when the Files tab is active

## Project Memory (MEMORY.md + memory curator)

Cross-session project memory is a single file in your workspace: **`.CodePapr/MEMORY.md`** (three sections: user preferences & constraints / tech stack & environment / architecture & known facts). It is readable, diffable, and can live in git; the memory panel is its editor.

**Who writes it**: the built-in memory curator (internal subagent, zero tools, fast tier) maintains it in the background at two checkpoints:

| Checkpoint | When | Trigger |
| --- | --- | --- |
| Delivery | End of turn | Multi-signal: explicit memory intent (“remember / from now on / please remember…”), durable prohibitions (“never use … again”), the Agent's `Memory candidate:` proposal in its final answer, or a verified test/build command. Never in Ask mode; plain modal words (“must / always…”) do not trigger. Plus a budget fallback: at 90% budget the file is condensed even without any signal (see below) |
| Pre-compaction | Before a compaction commit (turn-end epoch, `/compact`, Goal, mid-loop) | Uses folded project turns. Pending memory writes are canceled when the turn or workspace changes or the 20-second budget expires. |

The curator reads only the user’s text and the assistant’s final answer from the relevant turns. For long messages, it prioritizes an explicit memory request, an assistant proposal, or the conclusion within the same budget. After a temporary failure, it can retry from surviving session history, including after a restart. It returns the full file content or `NO_CHANGE`.

**Budget-pressure consolidation** (ADR-017): once the file reaches 90% of the hard cap (~3600 tokens or 108 lines), delivery switches to `consolidate`: merge duplicates, tighten wording, drop outdated or instantly-detectable entries, and land at or under the target (≤3200 tokens / ≤100 lines — output over that line is rejected and not written). The pre-compaction checkpoint uses the same mode under the same condition, including when there is no memory signal. If a consolidation attempt does not land and the file is unchanged, later turns do not retry just because a test command succeeded. An explicit “remember”, a durable prohibition, or the Agent's `Memory candidate:` can break that throttle. After a successful write that is still over the pressure line, the next turn consolidates again.

**Mechanical guardrails**: secrets are redacted; injection instructions / dangerous commands / policy bypasses are rejected; files over 120 lines or ~4000 tokens are rejected. In update mode, “no additions while dropping more than half the items” is memory-washing and is rejected. Consolidation may drop more than half, but the surviving text must still match existing facts — replacing the file with a different set of facts is rejected — and output over the target line is rejected too (lists, tables, and paragraphs all count; headings and table separators do not). Saves check the version that was read. On conflict, the panel can reload and the CLI curator reads the latest version and retries once. **Shell paths**: the Agent's `write / patch / diff` are rejected; `bash / exec` is blocked kernel-level on macOS and rolled back by a before/after check on Windows/Linux (a command that creates the memory file only raises a warning — a transient read failure cannot be told apart, so nothing is deleted) — the file is only maintained by the curator and the panel.

**The Agent does not write memory**: `memory_write / memory_search / memory_list / memory_forget` are retired, and direct writes to `.CodePapr/MEMORY.md` by the Agent are intercepted and rejected. When the Agent finds a durable fact, it should end its final answer with a separate line starting with `Memory candidate:` — the delivery gate then triggers the curator to validate and fold it in (a controlled proposal, not a raw write), and you can confirm or correct it in the conversation or the panel.

**Injection**: every turn reads the file and renders Session Bootstrap (no frozen ledger snapshot). A saved change takes effect **on the next turn** — if the file changed, the session prefix is rebuilt once (a one-time cache miss) in exchange for “save now, effective next turn”.

**Migration**: on first open, the legacy ledger is exported into a MEMORY.md seed (`confirmed + active` entries, deduped by content; skipped if the file already exists), then all memory tables are dropped. No manual work required.

**Panel**: Context inspector → Memory tab. Editor with line/token budget bar, save button, and curator status line (idle / updated / rejected / failed / timed out).

## Media and Computer Use

Ask the Agent in chat to read or generate an image, transcribe audio, or speak text. Image reading uses the configured vision route. Generation and audio currently use an official OpenAI profile. For transcription, provide the audio file's workspace path. Results appear in chat.

On Windows or macOS, name the app you want the Agent to operate and confirm the native prompt. Access lasts up to 10 minutes and ends when you switch conversations or stop the run. Screenshots or control names may be sent to the selected model.

## Code Intelligence (lsp / list)

LLM-facing code intelligence is provided by the `lsp` tool and `list` (directory tree + per-file lightweight symbols).

**Code navigation** supports `goToDefinition`, `findReferences`, `hover`, `documentSymbol`, `workspaceSymbol`, `goToImplementation`, `prepareCallHierarchy`, `incomingCalls` and `outgoingCalls`. The desktop uses the language server's response even when empty. Some operations can use the AST project graph when the language server is unavailable. Results include `source` and `confidence`.

Navigation takes one-based lines and columns. Columns count UTF-16 code units. Offline call hierarchies show immediate callers or callees. References report the first call per direct caller, using the caller’s declaration if the use site is unknown. Pass `includeDeclaration: false` to omit the target declaration. Provide a full project-relative path and column to distinguish namesakes.

`diagnostics` summarizes open files in the active workspace. Pass `relativePath` to check one file. Retry if diagnostics are pending or skipped. Canceling diagnostics after a write leaves the saved changes in place.

When `lsp_edit` renames a symbol or applies a code action, a version conflict in any target file stops the entire edit. Compare the editor text with the file on disk, save the changes you want to keep and reread the affected files before retrying.

**Project structure**: `list` browses the directory tree and automatically attaches lightweight per-file symbols (top-level symbols per code file, AST-based, no LSP needed).

> The `graph` tool (full / lookup / dependency / impact / implementations / entrypoints / smart_context / dead_code / circular_deps / type_hierarchy / suggest_refactors / test_impact / generate_tests — 14 actions) is **soft-hidden from the main Agent's LLM** — the main Agent uses `list` + `lsp` for structure and navigation, and delegates cross-module dependency/impact analysis to Explore. `graph` is still provided to the Explore sub-agent via allowlist, and serves UI panels and the AST fallback backend for `lsp` point queries.

## Project-Level Customization

### Project Rules

Reads `.CodePapr/AGENTS.md`. Content is injected into the system prompt (unfilled placeholder lines are stripped first). Opening a workspace writes the default file when it is missing and fills empty Verify commands from detected scripts; an existing file only gets empty Verify lines filled, and a blank file opts out. Suitable for: project conventions, directory structure, off-limits scope, verification criteria. Sub-agents (including Explore) inherit the same project rules.

### Custom Sub-Agents

Declare in `.CodePapr/agents/<name>.md` with YAML frontmatter + body:

```yaml
---
description: Code review, identify risks and suggest minimal fixes
mode: subagent
model: fast
temperature: 0.2
tools:
  read: true
  grep: true
---
You are a reviewer, a read-only code-review sub-agent.
```

`mode` values: `subagent` (default, delegable via the `task` tool), `all` (delegable + `@name` forces delegation), `primary` (only via `@name`; **excluded** from the `task` tool's spontaneous catalog). `@explore check auth` makes the main agent delegate immediately via `task`; `@explore @scout login flow and official docs` asks for parallel `task` calls in the same reply. `@` does not swap the primary agent's identity or system prompt.

Omitting `tools` inherits every tool available to that sub-agent; an empty `tools:` block disables all tools (pure reasoning). A one-line form is also accepted: `tools: read, grep`.

`model` accepts `fast`, `mentor`, or a specific model name. If you leave the `mentor` API key blank, it uses the primary key only when the API mode, API format, and effective base URL all match the primary profile. Set a separate key for `mentor` when using another gateway.

### Skills

Skills are reusable playbooks for the main Agent, placed under `.CodePapr/skills/` in two layouts:

- Nested: `.CodePapr/skills/<name>/SKILL.md`
- Flat: `.CodePapr/skills/<name>.md`

They do not create sub-agents at runtime; instead they serve as project-level context the model can choose from. Only name + description are injected into stable context; full content is loaded on demand via the `skill` tool (max 500KB). Default includes a `search` Skill (search strategy). Enable/disable state is saved in `.CodePapr/project.sqlite`.

**Skill Marketplace**: The desktop app includes a built-in skill marketplace that pulls listings from GitHub (`zerone-agent/agent-use-skills`), supporting one-click install into the project. Installed skills are tracked in `.CodePapr/skills-lock.json` (listing id, written Skill paths, SHA-256). Plugin packs record their sub-skill directories; deleting a local Skill removes it from the lock file.

### Chat Commands (Slash Commands)

Type `/` to open the command autocomplete palette.

**Primary model built-in commands:** `/review` `/fix` `/test` `/explain` `/diagnose` `/refactor` `/doc` `/new` `/optimize` `/build` `/goal`

**Fast model built-in commands:** `/search` `/lint` `/clean` `/commit` `/summary`

**Local commands** include `/help`, `/commands`, `/compact` and `/undo`. Generating a summary with `/compact` may call a model and consume tokens.

### Custom Chat Commands

Declare prompt templates in `.CodePapr/commands/<name>.md` to register them as slash commands `/<name>` in the chat input.

#### 1. Frontmatter Configuration and Template Syntax

```markdown
---
description: Short command description (displayed in / autocomplete menu and /help)
usage: Usage hint (e.g. /mycmd <args>)
example: Example usage (e.g. /mycmd fix animation lag)
model: fast
---
Prompt template body supporting dynamic placeholders:
- $ARGUMENTS  : Replaced with all arguments entered after the command
- $1, $2 ...  : Replaced with the 1st, 2nd positional argument
- @path       : Reads a workspace file and embeds its contents in a code block
- @$1         : Reads the path given as the first argument. Quote paths with spaces when invoking the command
- !`cmd`      : Runs a simple command and embeds its output. Pipes and compound commands are unsupported
```

The optional `model` field accepts `fast`, `primary`, `mentor` or a model ID. To delegate, add `agent: Scout` on its own line in the header, replacing Scout with an enabled project subagent. Leave inline comments off field values.

Template directives expand once from left to right. Markers inside arguments, file contents and command output stay literal. Ask mode reads referenced files and shows a notice when it skips an inline command. Plan mode asks the model to propose changes first and retains its usual tool permissions.

#### 2. Practical Examples

##### Example A: Static Page & Rendering Logic Diagnosis (Zero Git Risk)
Ideal for static or pure frontend projects containing `index.html`, CSS, and JS:
```markdown
---
description: Diagnose index.html page structure and visual rendering logic
usage: /pagecheck [observed issue or question]
example: /pagecheck check if animations or style imports have issues
model: fast
---
Please help diagnose the page structure and rendering logic of this static project.

### Page Entrypoint (@index.html)
@index.html

---
### User Question
$ARGUMENTS

### Requirements:
1. Check CSS and JS import paths and tag structure in index.html.
2. Objectively analyze rendering or interaction issues reported by the user and provide actionable suggestions.
```

##### Example B: Dependency & Script Architecture Analysis
```markdown
---
description: Analyze package.json dependencies and scripts
usage: /depcheck [question]
example: /depcheck which scripts are related to testing?
model: fast
---
Please answer the user's question based on the project root configuration.

### Root Config (package.json)
@package.json

---
### User Focus
$ARGUMENTS
```

##### Example C: Git Workspace Review (Safe Read-Only Execution)
```markdown
---
description: Inspect workspace Git status and Diff for code review
usage: /gitcheck [review focus]
model: fast
---
Please review current workspace changes:
Current status: !`git status -s`
Diff:
```diff
!`git diff HEAD`
```
Focus area: $ARGUMENTS
```

#### 3. Creation and Management
- **Method 1 (UI, Recommended)**: Click **Project Config** in the toolbar → switch to the **Commands** tab → enter command name, click **Create Command**, edit in the Monaco editor, and click **Save**.
- **Method 2 (Filesystem)**: Create `.CodePapr/commands/<name>.md` in your project workspace. Changes take effect immediately.
- **Verification & Testing**: Type `/` in the chat input to see autocomplete entries, or run `/help` to view all registered custom commands. If an `@path` file does not exist in the current project, CodePapr gracefully reports the read failure without altering any files.

## External Path Permissions

The desktop checks external absolute paths used for reads, writes, directory listings and commands. Existing grants can be reused. Protected directories are blocked. Depending on the operation and whether the path exists, you can deny access, allow one existing file or allow a folder and its descendants.

Path grants are saved in an application-wide allowlist and can affect later access from other projects. For one file, choose the single-file option (允许此文件). A one-time confirmation for a risky command is separate from a path grant. Some commands are blocked outright.

## macOS Command Sandbox

> **macOS only**: on Windows / Linux there is currently **no** equivalent process-level sandbox — a narrowed app profile (`network: false` / `local ≤ read`) does not actually constrain its bash/backend processes (iframe-side CSP isolation is unaffected). The UI debug log pushes a warning when a narrowed profile is detected; a cross-platform sandbox is a separate work item.

On macOS the `bash` tool, shell sessions, and app backend processes run inside a `sandbox-exec` sandbox:

- **Readable**: system dirs (/bin, /usr, /System, /Library, etc.), /opt/homebrew (Homebrew tools), PATH directories, the workspace, and authorized external paths
- **Writable**: the workspace, the temp directory, tool cache dirs (~/.npm, ~/.cache, ~/.cargo, ~/.local, ~/.nvm, ~/.volta), and authorized external paths
- **Always denied** (even in YOLO mode): ~/.ssh, ~/.gnupg, ~/.config, ~/.aws, ~/.azure, ~/.kube, ~/.git, ~/.CodePapr
- Common HOME tool configs (.gitconfig, .npmrc, etc.) are allowed read-only by default; other HOME files require external authorization when needed
- **IPC**: mach-lookup is allowed (`osascript` etc. need to reach system services), along with lsopen (the dedicated operation for `open` to launch apps/files/URLs) and sysctl-read (`ps`/`pgrep` reading the process table); each system service enforces its own authorization, and file/network rules above still apply

## Toast Notifications

The desktop uses non-blocking Toast notifications instead of traditional alerts:

- Four types: `info` / `success` / `warning` / `error`
- Default 4.5s auto-dismiss; `error` type defaults to 8s
- Max 5 simultaneous; oldest discarded when overflowing
- Currently used in file attachment drag-and-drop and other scenarios

## Character Roleplay

> **Experimental feature**: off by default. Enable "Characters" under Settings → General → Experimental features to reveal the toolbar entry.

Create, import, and activate AI personas so the Agent speaks to you with a specific character's identity.

**Creating a character:** Click the character button in the toolbar → "New Character", fill in:
- **Basic info**: Name, avatar (upload image)
- **Persona fields**: Description (appearance/background), Personality (speaking style/traits), Scenario (initial context), First Message
- **Example dialog**: Separate dialog groups with `<START>` to define speaking style
- **Advanced**: System prompt (additional instructions), Tags, Creator, Version

**Importing character cards:** Supports PNG character cards (SillyTavern / CCv3 spec) and JSON file import. JSON data in PNGs is embedded as tEXt/iTXt chunks; the avatar is imported as well.

**Exporting character cards:** Export characters as PNG cards for cross-tool use. Portable voice settings (speed, sample steps, sentences per chunk, playback mode, languages) are written to `extensions.codepapr.voice`; local reference audio and fine-tuned model files are not exported — re-upload a reference audio on the target machine before enabling voice.

**Activating a character:** Click Enable on the character editor — unsaved edits are saved automatically first. Enable applies to the **current session only**; clicking a name in the list opens it for editing and does not activate it. In an empty session, switching characters replaces the greeting with the new character's first message. Opening the panel selects the character already enabled for this session. The profile is injected into the Session Bootstrap (not ImmutablePrefix), so switching characters does not break the DeepSeek system-prefix cache. Default is a coding persona: the character colors tone while still writing code and using tools. Switch to Roleplay in the character panel for stage-play format. In Ask / Plan modes the character is always injected as a coding persona; the roleplay format only applies in Agent mode. New sessions start with no character.

**Background activity.** Open a saved character's **Background activity** tab to opt in. While CodePapr is open, the character uses the configured model to choose what to do or whether to rest. Set its interval and daily token limit (10,000,000 by default), and optionally allow public web search and reading. Expand a journal entry to see the objective, actions taken, sources, model usage, and reason it stopped.

**Roleplay format convention (roleplay mode only):**
- `*Asterisk-wrapped text*` → Actions/narration/scene description (not spoken by TTS)
- Plain text → Character dialogue (spoken by TTS)
- `**Bold text**` → Emphasis/stress (spoken with extra stress)
- `(Parenthetical)` → Tone indicators like `(whispering)` or `（轻声）` (not spoken)

## Text-to-Speech (TTS)

> **Experimental feature**: off by default. Enable "Voice" under Settings → General → Experimental features to reveal voice controls. Auto-read also requires an enabled character (turn on "Characters" too).

The voice system is powered by GPT-SoVITS for local voice cloning, enabling characters to read dialogue aloud.

**Installing GPT-SoVITS:** Click the TTS speaker button in ChatPanel for the first time — if not installed, the installer wizard appears automatically. Or trigger installation from the Voice Tab in the character editor. The installer runs: Python check → clone GPT-SoVITS repo → pip install → download pretrained models (~2GB, using hf-mirror source) → verify. Requires Python 3.10+ installed.

**Configuring voice for a character:**
1. Open the character editor (toolbar character avatar button) → Voice Tab
2. Upload reference audio (3-10s, 5s recommended, clean voice, WAV/MP3/M4A/AAC, 16kHz+)
3. Enter reference text (the exact words spoken in the audio)
4. Select reference audio language and speech language
5. Adjust speed (50%-200%), synthesis speed (4=fastest / 8=balanced / 16=highest quality), sentence chunking (1-5)
6. Click "Test" to preview
7. Finally flip the "Voice Output" switch (it refuses to turn on without a reference audio and transcript)

**Playback modes:** The character panel's Voice Tab exposes four modes; `ws-batch` is the default and recommended one: synthesis runs over a persistent WebSocket where each request carries one chunk (3 merged sentences by default, adjustable 1-5 via "sentence chunking"), ~1-2s to first word. The others: `streamed-pipeline` / `streamed-pcm` (per-sentence HTTP with PCM direct playback) and `whole` (wait for the full reply, slowest start but most coherent).

**Playback controls:**
- Characters with voice enabled auto-read AI replies
- Hover over any AI reply to reveal a "Replay" button to hear it again
- Cancel the current Agent message to stop ongoing playback
- The TTS speaker button in ChatPanel starts the GPT-SoVITS service or shows service logs/status

**GPU warmup:** On Apple Silicon Macs, after first starting the TTS service, manually click "GPU Warmup" in the Voice Tab of the character editor to pre-compile Metal kernels, avoiding 5-15s delay on first synthesis.

**Voice fine-tuning:** In the character editor Voice Tab, "Generate Training Data" (LLM writes character script → synthesize ~2min training audio), then "Start Fine-Tune" (background training, typically 30-60min). Once complete, enable the fine-tuned model for more natural sound and faster synthesis.

## Writing Effective Tasks

Recommended:
> Fix the issue where background processes aren't stopped after preview closes in packages/@codepapr/ui. First find the binding logic between current preview session and background processes, then make minimal changes.

Not great:
> Fix the preview for me.

## Typical Workflows

### 1. Understand First, Then Execute
1. Ask: Explain system structure, locate modules
2. Plan: Output task checklist and verification approach
3. Agent: Execute per the checklist

### 2. Direct Bug Fix
Go straight to Agent mode with a clear objective and affected file scope.

### 3. Generate Data Visualizations
Switch to App mode to let the Agent explore data and generate an interactive app — perfect for database analysis, relationship diagrams, dashboards, and more.

### 4. Conversation Reset Rollback
To redo a turn, choose **Reset to here** on its user message. Check whether a code snapshot is available, confirm the reset and revise the restored input.

## Data Locations

| Path | Purpose |
| --- | --- |
| `~/.codepapr/codepapr.sqlite` | Global settings, model profiles and external path grants |
| `<workspace>/.CodePapr/project.sqlite` | Project state, conversations and cache |
| `<workspace>/.CodePapr/chat-images/` | Images referenced by conversations |
| `<workspace>/.CodePapr/git/` | CodePapr version history and checkpoints |
| `<workspace>/.CodePapr/MEMORY.md` | Project memory shared across sessions |
| `<workspace>/.CodePapr/skills/`, `agents/`, `commands/` | Project skills, sub-agents and commands |
| `<workspace>/.CodePapr/apps/<appId>/` | Project app installations and project-specific app files |
| `~/.codepapr/apps/<appId>/` | Global app installations |
| `~/.codepapr/voices` | Character reference audio files |
| `~/.codepapr/gpt-sovits` | GPT-SoVITS installation and models |

**Model credentials.** The desktop and standalone host share a Stronghold vault. Model API keys live in `com.codepapr.desktop/` under the local application data directory. Its parent defaults to `%LOCALAPPDATA%` on Windows, `~/Library/Application Support/` on macOS and `$XDG_DATA_HOME` or `~/.local/share/` on Linux. Set `CODEPAPR_SETTINGS_VAULT_DIR` to override the vault directory. Protect `vault.hold`, `vault.key`, `salt.txt` and the settings database. Custom headers and other settings can also contain sensitive information.

**App data.** `papr.db` and the inbox use `db.sqlite` in the active installation. Projects using the same global copy share this database. With a project open, `papr.fs` uses `<workspace>/.CodePapr/apps/<appId>/data/` even for global apps. Without a project it uses the global installation’s `data/` directory. A project directory containing only data and no `manifest.json` does not shadow the global app.

## CLI and standalone host

`codepapr-cli run` sends the prompt as plain text. Desktop chat slash commands and project templates are not expanded.

Use `codepapr-cli chat` for a single prompt or an interactive conversation. It uses a fixed tool set and Agent mode. Its `--json` response contains only `response` and `user`. Use `codepapr-cli run` for automation. It shares the desktop’s Node Agent runtime and Rust tool host and supports modes, permission policies, event traces and result files.

Use UTF-8 for piped input. Without a prompt, an empty pipe makes `chat` exit with code 1. A read error also stops the request so the instruction is never sent without its input. An explicit `run` prompt takes precedence over stdin. `chat --raw` prints individual JSON frames. Combining it with `--json` causes a usage error with exit code 2.

Redirected `fs read` output preserves the returned text’s final newline. Check truncation notices when using byte limits or line ranges. When a snapshot operation is busy, `status` and `git status` exit with code 1 and keep the structured response in `--json` mode. Retry when the other window finishes.

### Prerequisite builds

```bash
cargo build --locked -p codepapr-cli -p codepapr-server
npm run build:sidecar -w @codepapr/ui
```

### Connecting to the host

- By default the CLI starts a child process over stdio. The desktop binds an ephemeral port on `127.0.0.1` and passes a temporary token through a pipe. The temporary file `codepapr-server-<desktop PID>.port` contains only the port and is removed after startup.
- To start a separate host from the repository root, run `./target/debug/codepapr-server --port 0`. Stderr reports the bound address and token file. The default token file is `codepapr-server-<host PID>.auth` in the system temporary directory. With `--port-file <path>`, the server writes the port to that file and the generated token to `<path>.auth`. Use `--auth-token-file` to supply an existing token file.
- In the client terminal, set `CODEPAPR_SERVER_URL=127.0.0.1:<actual port>` without a URL scheme and **set `CODEPAPR_AUTH_TOKEN` to the contents of the token file**. The CLI can override these with `--server` and `--auth-token`. Only loopback connections are supported. See the [setup guide](SETUP.en.md) for shell commands.
- Each TCP connection has its own Agent runtime. MCP confirmations go to the requesting connection. Clients can share a host. Use different session IDs for concurrent tasks and avoid simultaneous edits to the same files.

### Example run

Run from the repository root and replace the project path. This example uses a saved model profile.

```bash
./target/debug/codepapr-cli -C /path/to/workspace run \
  --mode agent --timeout-ms 300000 \
  --events-jsonl ./run.jsonl --result-json ./out.json \
  "add unit tests for src/util.ts"
```

Use `-p`, `-m` and `--base-url` to select a provider, model and endpoint. A saved key is reused only for a matching provider and endpoint. Official endpoints can also use `DEEPSEEK_API_KEY`, `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`. Save a separate profile for a custom gateway.

### Exit codes

| code | meaning |
|---|---|
| 0 | finished normally (exitReason=completed) |
| 1 | Configuration, runtime, session restore/save or output error |
| 2 | Run exceeded `--timeout-ms` |
| 3 | Permission denied. Earlier actions are not automatically rolled back |
| 130 | Interrupted by Ctrl+C |

### Key flags

- `--mode ask|plan|agent` defaults to `agent`. App mode is desktop-only. `--tools-preset default|minimal` overrides the saved tool profile.
- `--permission allowlist.json` approves matching requests for external paths and commands requiring confirmation. Supply a JSON array. Each rule needs at least one of `tool`, `operation`, `pathGlob` or `pathContains`. All specified fields within a rule must match. Unmatched requests are denied by default. `--yolo` approves requests automatically. Paths already allowed by the host may bypass a new prompt.
- In Plan mode, unanswered `question` calls are skipped by default and logged as `question.skipped`. Use `--question-auto` to pick the first option. `--question-answers answers.json` enables automatic answers and gives priority to a JSON map of question text to answers.
- `--session-id <id>` resumes a conversation in the same project and saves history after a successful run. If another process saved first, the run reports a conflict and exits with code 1, preserving the first writer’s history. Omit the flag for a temporary session.
- `--events-jsonl` appends events and `--result-json` writes the result. Protect these files as they can contain commands, arguments, model output and project content. When the final line lacks a newline, the CLI validates that line before appending. If it is invalid or exceeds 32 MiB, the file is left intact. Continue with a new path.

### Event line protocol (`--events-jsonl`, v1)

One JSON object per line with common fields `{"v":1,"ts":<epoch ms>,"sessionId":"...","type":...}`:

| type | extra fields |
|---|---|
| `run.start` | `mode,model,provider,workspace,tools` |
| `message.restart` | `attempt,maxRetries` |
| `tool.start` | `toolCallId,toolName,arguments` |
| `tool.end` | `toolCallId,toolName,success,errorPreview?,outputPreview?` (truncated to 2048 chars) |
| `message.delta` | `channel,delta` with channel `content` or `reasoning` |
| `message.end` | `round,hasToolCalls,contentChars` |
| `permission` | `kind,operation,toolName,path,command,reason,approved` |
| `harness` | `name,payload` with names such as `question.answered`, `tool.unsupported` and `todo.updated` |
| `session.persistence` | `status` for runs with an explicit session ID |
| `error` | `error` |
| `run.end` | `exitReason,exitCode` |

### Result document (`--result-json`)

```json
{
  "v": 1, "sessionId": "...", "mode": "agent", "model": "...", "provider": "...",
  "workspace": "...", "finalText": "...",
  "toolCalls": [{ "name": "read", "ok": true, "ms": 8 }],
  "usage": { "newInputTokens": 0, "cacheReadTokens": 0, "outputTokens": 0 },
  "exitReason": "completed"
}
```

With `--session-id`, check `sessionPersistence.status` for `saved`, `conflict`, `restore-failed`, `write-failed` or `not-attempted`.

### Headless limits

`run` omits the desktop browser, computer control, App management and publishing, `graph` and `task` delegation. Use `diagnostics` for a specific file or open files. Project-wide `project: true` is unavailable. The `todo` list stays in memory during the run.

### Smoke verification

```bash
npm run harness:smoke   # Exercise runs, permissions, timeouts and sessions with a mock provider
```

## FAQ

### No API key on startup
Check the primary profile’s provider, endpoint and key in **Settings → LLM**, test the connection and save. For a custom CLI gateway, use a matching profile. `CODEPAPR_AUTH_TOKEN` authenticates only the local host.

### Tests still show old results after code changes
Rebuild affected packages before retesting. Many packages participate in tests through their dist entry points.

### Agent encounters vite/tsc/eslint errors
First assume dependencies aren't installed or local packages aren't built.
