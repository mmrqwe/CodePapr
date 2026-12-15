// Shared across locales. Keep signatures independent of the worker's own tool catalog.
const sdk = `window.papr (async unless marked sync)
papr.app.info() -> {appId, name, version, permissions, local, network, backendUrl}
papr.db.get(key) / set(key, jsonValue) / delete(key) / keys()
papr.fs.writeFile(path, content, {encoding?: "utf8" | "base64"}?)
papr.fs.readFile(path, {maxBytes?, encoding?: "utf8" | "base64"}?)
papr.fs.exists(path) / list(path?) / delete(path)
papr.http.request({method, url, headers?, body?, maxBytes?})
  method: GET | POST | PUT | PATCH | DELETE | HEAD
  headers: Authorization, Accept, Content-Type, Accept-Language, X-*
papr.http.get(url, maxBytes?) / post(url, body, contentType?)
papr.agent.run({agent, task}, onProgress?) -> {content, steps}
  onProgress(event): tool-call-start | tool-call-end | content-delta
  manifest.agents[]: {name, model: "main" | "fast" | "mentor", systemPrompt, tools?, maxToolRounds?, inheritContext?}
  inheritContext: {projectRules?, skills?, projectMemory?, customPrompt?}
papr.events.on(channel, ({channel, seq, ts, payload}) => ...) -> unsubscribe (sync)
papr.db.get("inbox:"+channel) -> Array<{seq, ts, payload}> (latest 200, read-only)
papr.window.getBounds() -> {x, y, width, height, contentWidth, contentHeight}
papr.window.setSize({width, height, box?: "content" | "overlay"})
papr.window.onBounds(callback) -> unsubscribe (sync)`;

const backend = `manifest.json
{"spec":"papr/0.1","name":"Report","local":"read","network":false,"command":"node","args":["server/index.js"],"port":3210}

server/index.js (cwd: .CodePapr/apps/<appId>/)
const http = require("node:http");
const { handle } = require("./routes");
const port = Number(process.env.PORT) || 3210;
const host = process.env.HOST || "127.0.0.1";
http.createServer(handle).listen(port, host);

server/routes.js
Handle trusted origins, CORS preflight (OPTIONS) and API routes here.

js/main.js
const api = window.__PAPR_BACKEND_URL;
if (api) await fetch(api + "/api/data");`;

const examples = {
  'todo-app': {
    spec: 'papr/0.1', name: 'AI Todo App', local: 'none', network: false,
    agents: [{ name: 'assistant', model: 'main', systemPrompt: 'Summarize the supplied tasks.' }],
  },
  'readme-dashboard': {
    spec: 'papr/0.1', name: 'Project Explorer', local: 'read', network: false,
    agents: [{ name: 'analyst', model: 'main', systemPrompt: 'Analyze README.md.', tools: ['read'] }],
  },
  'stock-ticker': {
    spec: 'papr/0.1', name: 'Ticker', kind: 'plugin', local: 'none', network: true,
    surface: { type: 'overlay', width: 320, height: 200, position: 'top-right' },
  },
  'arch-canvas': {
    spec: 'papr/0.1', name: 'Canvas', kind: 'plugin', local: 'none', network: false,
    surface: { type: 'panel', width: 420, height: 280 },
    inbox: { scene: { description: 'Replace canvas', example: { op: 'replace', nodes: [], edges: [] } } },
  },
};

export const APP_REFERENCE = { sdk, backend, examples };
