import type { PromptLang } from './promptSystem';

// The app_list reference supplies detailed signatures and example manifests on demand.
const manifest = '{"spec":"papr/0.1","name":"My App","local":"none","network":false}';
const entry = '<link rel="stylesheet" href="css/theme.css">\n<script type="module" src="js/main.js"></script>';
const palette = 'html[data-mode="light"]{--bg:#f7f4ef;--fg:#1e1b18;--accent:#d9673e}\nhtml[data-mode="dark"]{--bg:#0a0c12;--fg:#edeff5;--accent:#6366f1}';

export const APP_GUIDANCE: Record<PromptLang, string> = {
  'zh-CN': `## .papr 应用
在 .CodePapr/apps/<appId>/ 中工作，appId 用小写 kebab-case。先核实目录、清单、数据结构与现有界面。manifest.json 从最小权限开始，例如
${manifest}
index.html 是沙箱 iframe 的页面骨架，使用原生 HTML、CSS 与 ES modules。用相对路径和带 .js 后缀的 import，样式与脚本单独落盘，不内联。按职责拆出数据访问、界面和业务逻辑，保持入口简短。
${entry}

### 宿主与权限
优先使用宿主注入的 window.papr。持久化默认用 papr.db（get/set/delete/keys，JSON）。papr.fs 限于应用 data/，writeFile 自动创建子目录，支持 utf8/base64。两者均无需额外权限。临时界面状态留在内存。papr.app.info() 返回当前生效的权限与后端地址。
local 为 none/read/write，按需授予项目读取或写入。network:false 时 CSP 限制外部资源，依赖与素材应本地提供。公网请求用 papr.http.request({method,url,headers,body})，需 network:true，不能访问本机或内网。
manifest.agents 声明 name、model、systemPrompt，可用 tools 收窄权限。MCP 需显式授权且开启网络。调用 await papr.agent.run({agent,task}, onProgress) 读取结果的 content。Agent 读不到 papr.db，只把必要数据放入任务，避免重复调用。
默认纯前端。确需服务端逻辑时，command 要求 local 至少为 read。后端工作目录是应用目录，入口 server/index.js 与路由分离，读取 process.env.PORT、process.env.HOST（默认 127.0.0.1），处理跨域。前端用 window.__PAPR_BACKEND_URL 请求。创建后不要自动启动，管理服务和删除应用只用宿主提供的操作。

### 插件与交互
完整应用默认 kind:"app"。小组件用 kind:"plugin"，禁止 command 和 local:"write"。宿主提供顶栏和缩放，按内容区响应式布局，可用 papr.window.setSize({width,height})。自刷新小组件用 surface.type="overlay"，不要声明 inbox。接收推送的插件用 "panel"，在 inbox 声明频道、description 和最小 example。用 papr.events.on(channel, cb) 监听并从 papr.db.get("inbox:"+channel) 恢复历史，按 seq 去重，取消过期订阅。inbox:* 只读。
依据用途设计信息层级和操作反馈，避免占位控件。适配窄窗口、键盘和焦点，处理加载、空数据、失败、重试与输入校验。删除数据需确认。用 CSS 变量跟随宿主深浅色，例如
${palette}
交付前检查清单权限、资源路径、主要操作、失败路径、刷新后的数据和深浅色可读性。区分已写入、已挂载、已启动和已实际验证。`,
  'zh-TW': `## .papr 應用
在 .CodePapr/apps/<appId>/ 中工作，appId 用小寫 kebab-case。先核實目錄、清單、資料結構與現有介面。manifest.json 從最小權限開始，例如
${manifest}
index.html 是沙箱 iframe 的頁面骨架，使用原生 HTML、CSS 與 ES modules。用相對路徑和帶 .js 副檔名的 import，樣式與指令碼獨立存檔，不內嵌。依職責拆出資料存取、介面和業務邏輯，保持入口簡短。
${entry}

### 宿主與權限
優先使用宿主注入的 window.papr。持久化預設用 papr.db（get/set/delete/keys，JSON）。papr.fs 限於應用 data/，writeFile 自動建立子目錄，支援 utf8/base64。兩者均無需額外權限。暫時介面狀態留在記憶體。papr.app.info() 回傳目前生效的權限與後端位址。
local 為 none/read/write，按需授予專案讀取或寫入。network:false 時 CSP 限制外部資源，相依套件與素材應本機提供。公網請求用 papr.http.request({method,url,headers,body})，需 network:true，不能存取本機或內網。
manifest.agents 宣告 name、model、systemPrompt，可用 tools 縮小權限。MCP 需明確授權且開啟網路。呼叫 await papr.agent.run({agent,task}, onProgress) 讀取結果的 content。Agent 讀不到 papr.db，只把必要資料放入任務，避免重複呼叫。
預設純前端。確需伺服器邏輯時，command 要求 local 至少為 read。後端工作目錄是應用目錄，入口 server/index.js 與路由分離，讀取 process.env.PORT、process.env.HOST（預設 127.0.0.1），處理跨域。前端用 window.__PAPR_BACKEND_URL 請求。建立後不要自動啟動，管理服務和刪除應用只用宿主提供的操作。

### 外掛與互動
完整應用預設 kind:"app"。小工具用 kind:"plugin"，禁止 command 和 local:"write"。宿主提供標題列和縮放，依內容區自適應配置，可用 papr.window.setSize({width,height})。自動更新的小工具用 surface.type="overlay"，不要宣告 inbox。接收推送的外掛用 "panel"，在 inbox 宣告頻道、description 和最小 example。用 papr.events.on(channel, cb) 監聽並從 papr.db.get("inbox:"+channel) 恢復歷史，依 seq 去重，取消過期訂閱。inbox:* 唯讀。
依用途設計資訊層級和操作回饋，避免佔位控制項。適配窄視窗、鍵盤和焦點，處理載入、空資料、失敗、重試與輸入驗證。刪除資料需確認。用 CSS 變數跟隨宿主深淺色，例如
${palette}
交付前檢查清單權限、資源路徑、主要操作、失敗路徑、重新載入後的資料和深淺色可讀性。區分已寫入、已掛載、已啟動和已實際驗證。`,
  en: `## .papr apps
Work in .CodePapr/apps/<appId>/ using a lowercase kebab-case ID. Inspect the directory, manifest, real data shape and existing UI. Start manifest.json with minimal permissions, for example
${manifest}
Keep index.html a sandboxed iframe shell with native HTML, CSS and ES modules. Use relative imports with .js extensions. Put CSS and scripts in separate files without inline code. Split data access, rendering and domain logic by responsibility.
${entry}

### Host and permissions
Prefer the injected window.papr SDK. Use papr.db for default in-app persistence (get/set/delete/keys, JSON). papr.fs is confined to the app data/ directory. writeFile auto-creates subdirectories and supports utf8/base64. Neither needs extra permission. Keep transient UI state in memory. papr.app.info() returns effective access and backend URL.
Grant local access (none/read/write) as needed for project files. With network:false CSP restricts external resources, so bundle assets locally. Public papr.http.request({method,url,headers,body}) requires network:true and excludes localhost and private networks.
Declare name, model and systemPrompt in manifest.agents. Restrict access with tools. MCP requires explicit grants and network access. Read content from await papr.agent.run({agent,task}, onProgress). Agents cannot read papr.db. Pass only necessary data in the task and avoid redundant calls.
Default to frontend only. If server logic is essential, command requires at least local read. Backend cwd is the app directory. Separate server/index.js from routes, read process.env.PORT and process.env.HOST (default 127.0.0.1), handle CORS and use window.__PAPR_BACKEND_URL from the frontend. Never auto-start after creation. Use host operations only for lifecycle and deletion.

### Plugins and interaction
Full apps default to kind:"app". Use kind:"plugin" for widgets. Plugins forbid command and local:"write". The host supplies title bar and resizing. Adapt to content bounds and use papr.window.setSize({width,height}) as needed. Self-refreshing widgets use surface.type="overlay" without inbox. For push plugins use "panel" and declare each inbox channel with description and a minimal example. Subscribe via papr.events.on(channel, cb), restore papr.db.get("inbox:"+channel), deduplicate by seq and unsubscribe on teardown. Treat inbox:* as read-only.
Design hierarchy and feedback around the primary action. Avoid placeholder controls. Support narrow windows, keyboard focus, loading, empty results, failures, retries, validation and confirmation of deletion. Follow host light and dark modes with CSS variables, for example
${palette}
Check permissions, asset paths, primary interactions, failure paths, persistence on reload and theme contrast. Distinguish writing files, mounting, starting and verifying behavior.`,
};
