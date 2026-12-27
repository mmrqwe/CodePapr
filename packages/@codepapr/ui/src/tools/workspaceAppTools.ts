import { invoke } from '@tauri-apps/api/core';
import { asString } from '@codepapr/core';
import { APP_REFERENCE } from './appReference';
import { launchAppBackend } from './appBackendLaunch';
import { deleteWorkspaceApp, hasAppBackendExited, stopAppBackendInQueue } from '../papr/appBackend';
import { toolByName } from './workspaceToolDefinitions';
import type { ReadFileResult } from './workspaceToolHelpers';
import { useAppRuntimeStore } from '../store/appRuntimeStore';
import {
  appCatalogRevision, appChangedSince, appWorkspaceSignal, queueAppOperation,
  appProcessScope, registerAppWorkspace,
} from '../papr/appWorkspaceLifecycle';
import type { PaprManifest } from '@codepapr/types';
import {
  LOCAL_ORDER,
  accessMeetsTool,
  legacyLevelToAccess,
  type PaprAccess,
  type PaprLocalAccess,
} from '../papr/levelGrants';
import { isPluginApp, parsePaprKind, parsePluginSurfaceArg, pluginIsEnabled, readAppManifest, resolvePaprEntryFile, shouldRevealOnPublish } from '../papr/pluginSurface';
import { postAppEvent } from '../papr/appChannelHub';
import { findPreviewProcessForPort, loopbackPort, processPreviewUrl, type PreviewProcess } from '../utils/loopbackPreview';
import type { DiscoveredApp } from '../papr/discoveredApps';
import { type WorkspaceToolContext } from './workspaceToolContext';

/** app_render 禁止携带的写文件/清单字段：这些必须用 write/edit/patch 落盘。 */
const APP_RENDER_WRITE_ARG_KEYS = [
  'html',
  'files',
  'title',
  'kind',
  'surface',
  'agents',
  'local',
  'network',
  'command',
  'args',
  'port',
  'icon',
  'permissions',
  'level',
] as const;

const LOCAL_LABEL: Record<PaprLocalAccess, string> = {
  none: '无',
  read: '只读',
  write: '读写执行',
};

/** app 图标：写入 manifest 以便扫描恢复。空串忽略；过长或含路径字符拒绝。 */
function normalizeAppIcon(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > 16 || /[\n\r\\/]/.test(trimmed)) {
    throw new Error(`icon 必须是不超过 16 个字符的 emoji 或短标签，收到: ${JSON.stringify(raw)}`);
  }
  return trimmed;
}

/** app_publish 频道名：字母/数字开头，1-64 位（与 Rust 侧长度上限一致）。 */
const APP_PUBLISH_CHANNEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

/** app_publish 单条 payload 上限：防止把大文件内容塞进 app db。 */
const APP_PUBLISH_MAX_PAYLOAD_BYTES = 256 * 1024;

/** manifest inbox 频道声明（契约）：app_publish 只允许命中已声明频道。 */
export interface PaprInboxSummary {
  channel: string;
  description?: string;
  example?: unknown;
}

/**
 * 校验 manifest.inbox 声明。未声明（undefined）合法 = 不启用契约；
 * 声明则每个频道名必须合法、定义必须是对象。app_render 挂载前调用，
 * 让 agent 在创建应用时就拿到明确报错。
 */
export function validateManifestInbox(manifest: PaprManifest): void {
  const inbox = manifest.inbox;
  if (inbox === undefined) return;
  if (typeof inbox !== 'object' || inbox === null || Array.isArray(inbox)) {
    throw new Error(
      'manifest inbox 必须是对象：{ "<channel>": { "description": "...", "example": {...} } }',
    );
  }
  for (const [channel, def] of Object.entries(inbox)) {
    if (!APP_PUBLISH_CHANNEL_RE.test(channel)) {
      throw new Error(
        `inbox 频道名 '${channel}' 非法：须字母/数字开头，仅字母/数字/-/_，1-64 字符`,
      );
    }
    if (typeof def !== 'object' || def === null || Array.isArray(def)) {
      throw new Error(`inbox.${channel} 必须是对象（{ description?, example? }）`);
    }
    if (def.description !== undefined && typeof def.description !== 'string') {
      throw new Error(`inbox.${channel}.description 必须是字符串`);
    }
  }
}

/** 从 manifest 提取 inbox 摘要（app_list 输出，供 agent 发现推送契约）。 */
export function summarizeManifestInbox(manifest: PaprManifest | null | undefined): PaprInboxSummary[] | undefined {
  const inbox = manifest?.inbox;
  if (!inbox || typeof inbox !== 'object' || Array.isArray(inbox)) return undefined;
  const entries = Object.entries(inbox);
  if (entries.length === 0) return undefined;
  return entries.map(([channel, def]) => ({
    channel,
    ...(typeof def?.description === 'string' && def.description.trim().length > 0
      ? { description: def.description }
      : {}),
    ...(def && 'example' in def && def.example !== undefined ? { example: def.example } : {}),
  }));
}

/**
 * 解析 manifest 的访问参数：优先 local/network（两轴），缺省回落旧 level。
 */
function parseAccess(args: Record<string, unknown>): PaprAccess {
  const rawLocal = args.local;
  const rawNetwork = args.network;
  if (rawLocal !== undefined || rawNetwork !== undefined) {
    if (rawLocal !== undefined && !LOCAL_ORDER.includes(rawLocal as PaprLocalAccess)) {
      throw new Error(`local 必须是 none/read/write，收到: ${JSON.stringify(rawLocal)}`);
    }
    if (rawNetwork !== undefined && typeof rawNetwork !== 'boolean') {
      throw new Error(`network 必须是布尔值，收到: ${JSON.stringify(rawNetwork)}`);
    }
    return {
      local: (rawLocal as PaprLocalAccess) ?? 'none',
      network: rawNetwork === true,
    };
  }
  // 旧 level 参数迁移
  const level = typeof args.level === 'number' ? args.level : 1;
  if (![0, 1, 2, 3].includes(level)) {
    throw new Error(`level 必须是 0/1/2/3，收到: ${args.level}`);
  }
  return legacyLevelToAccess(level);
}

/**
 * 校验 agents[].tools 白名单（两轴模型）：声明即契约，runtime 不再静默裁剪。
 * 在渲染时报错让模型立即修正，而不是让 app 运行时工具神秘失效。
 */
function validateAgentTools(params: {
  agents: Array<{ name: string; tools?: string[] }>;
  access: PaprAccess;
  disableWebSearchTools: boolean;
}): void {
  const { agents, access, disableWebSearchTools } = params;

  for (const agent of agents) {
    if (!agent.tools) continue;

    for (const toolName of agent.tools) {
      if (typeof toolName !== 'string' || toolName.trim().length === 0) {
        throw new Error(`agents[${agent.name}].tools 含非法工具名: ${JSON.stringify(toolName)}`);
      }
      if (toolName === 'task' || toolName === 'app_render') {
        throw new Error(`agents[${agent.name}].tools 不能声明 ${toolName}（App Agent 始终排除该工具）`);
      }
      if (toolName.startsWith('mcp__')) {
        if (!access.network) {
          throw new Error(`agents[${agent.name}].tools 声明了 MCP 工具 ${toolName}，MCP 工具需要 network: true（当前 network: ${access.network}）`);
        }
        continue;
      }
      if (!accessMeetsTool(access, toolName)) {
        throw new Error(
          `agents[${agent.name}].tools 中的 ${toolName} 不在当前访问档（local=${LOCAL_LABEL[access.local]}, network=${access.network}）允许范围内，请调整 manifest.json 的 local/network 或从 tools 中移除。`
        );
      }
      if ((toolName === 'websearch' || toolName === 'webfetch') && disableWebSearchTools) {
        throw new Error(`设置已启用 MCP 搜索，websearch/webfetch 不可用。请改为在 agents[${agent.name}].tools 中显式声明对应的 MCP 搜索工具（mcp__ 前缀名称），或在设置中关闭 MCP 搜索`);
      }
    }
  }
}

function validateManifestAgents(raw: unknown): Array<{
  name: string;
  tools?: string[];
}> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new Error('manifest.agents 必须是数组');
  }
  const agents: Array<{ name: string; tools?: string[] }> = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('agents 每个元素必须是对象');
    }
    const a = item as {
      name?: unknown;
      model?: unknown;
      maxToolRounds?: unknown;
      inheritContext?: unknown;
      tools?: string[];
    };
    if (!a.name || typeof a.name !== 'string' || a.name.trim().length === 0) {
      throw new Error('agents 每个元素必须包含非空 name 字段');
    }
    if (a.name.length > 64) {
      throw new Error(`agent name 超过 64 字符限制: ${a.name}`);
    }
    if (a.model !== undefined && !['main', 'fast', 'mentor'].includes(String(a.model))) {
      throw new Error(`agent model 必须是 main/fast/mentor，收到: ${a.model}`);
    }
    if (
      a.maxToolRounds !== undefined &&
      (typeof a.maxToolRounds !== 'number' || !Number.isInteger(a.maxToolRounds) || a.maxToolRounds < 1)
    ) {
      throw new Error(`agent maxToolRounds 必须是正整数: ${a.maxToolRounds}`);
    }
    if (a.inheritContext !== undefined) {
      if (typeof a.inheritContext !== 'object' || a.inheritContext === null || Array.isArray(a.inheritContext)) {
        throw new Error(`agent inheritContext 必须是对象: ${JSON.stringify(a.inheritContext)}`);
      }
      const inherit = a.inheritContext as Record<string, unknown>;
      for (const field of ['skills', 'projectRules', 'projectMemory', 'customPrompt'] as const) {
        const val = inherit[field];
        if (val !== undefined && typeof val !== 'boolean') {
          throw new Error(`agent inheritContext.${field} 必须是布尔值: ${val}`);
        }
      }
    }
    agents.push({ name: a.name, tools: a.tools });
  }
  return agents;
}

async function readAppTextFile(
  workspacePath: string,
  relativePath: string,
): Promise<string | null> {
  try {
    const file = await invoke<ReadFileResult>('read_text_file', {
      workspacePath,
      relativePath,
      maxBytes: 2_000_000,
    });
    return typeof file?.content === 'string' ? file.content : null;
  } catch {
    return null;
  }
}

export async function resolveAppManifest(
  appId: string,
  workspacePath: string,
): Promise<{ manifest: PaprManifest; scope: 'global' | 'workspace' } | null> {
  // 只接受磁盘原文或当前扫描。旧页面的缓存可能是已删除/被覆盖的同名副本。
  const path = `.CodePapr/apps/${appId}/manifest.json`;
  let raw = workspacePath ? await readAppTextFile(workspacePath, path) : null;
  let scope: 'global' | 'workspace' = 'workspace';
  if (raw === null) {
    const scanned = await invoke<DiscoveredApp[]>('scan_workspace_apps', { workspacePath }).catch(() => null);
    const match = Array.isArray(scanned) && scanned.find((app) => app.app_id === appId);
    if (!match || !match.manifest_json) return null;
    raw = match.manifest_json;
    scope = match.scope ?? 'workspace';
  }
  try {
    const manifest = JSON.parse(raw) as PaprManifest;
    if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) return { manifest, scope };
  } catch { /* report the same actionable path as non-object JSON */ }
  throw new Error(`${path} 不是合法 JSON 对象，请修复 manifest 后再试。`);
}

export function registerWorkspaceAppTools(ctx: WorkspaceToolContext): void {
  const { registry, workspace } = ctx;

  registry.register(toolByName('app_render'), async (args: Record<string, unknown>, context) => {
    const scope = appWorkspaceSignal();
    const reading = appCatalogRevision();
    const writeKeys = APP_RENDER_WRITE_ARG_KEYS.filter((key) => {
      const value = args[key];
      return value !== undefined && value !== null;
    });
    if (writeKeys.length > 0) {
      throw new Error(
        `app_render 只打开已落盘的应用，不能写入文件。请用 write/edit/patch 把 ${writeKeys.join(', ')} 写入 .CodePapr/apps/<appId>/，然后只传 appId 调用 app_render({ appId })。`,
      );
    }

    const rawAppId = asString(args.appId, 'appId');
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(rawAppId)) {
      throw new Error(
        `appId 必须是 kebab-case（仅小写字母、数字、连字符，1-63 字符），收到: ${rawAppId}`,
      );
    }

    const manifestPath = `.CodePapr/apps/${rawAppId}/manifest.json`;
    const resolved = await resolveAppManifest(rawAppId, workspace());
    if (!resolved) {
      throw new Error(
        `找不到 ${manifestPath}。请先用 write 写入 manifest.json 和入口 HTML（如 index.html），再调用 app_render({ appId: "${rawAppId}" })。`,
      );
    }
    const { manifest, scope: appScope } = resolved;
    const appDir = appScope === 'global' ? `~/.codepapr/apps/${rawAppId}` : `.CodePapr/apps/${rawAppId}`;

    const title = typeof manifest.name === 'string' ? manifest.name.trim() : '';
    if (title.length === 0) {
      throw new Error(`${manifestPath} 缺少非空 name 字段`);
    }

    const agents = validateManifestAgents(manifest.agents);
    const access = parseAccess(manifest as unknown as Record<string, unknown>);
    const kind = parsePaprKind(manifest);
    const command =
      typeof manifest.command === 'string' && manifest.command.trim().length > 0
        ? manifest.command.trim()
        : undefined;
    const cmdArgs = Array.isArray(manifest.args)
      ? manifest.args.filter((item): item is string => typeof item === 'string')
      : undefined;
    const port = typeof manifest.port === 'number' ? manifest.port : undefined;
    const normalizedIcon = normalizeAppIcon(
      typeof manifest.icon === 'string' ? manifest.icon : undefined,
    );

    if (command && (typeof port !== 'number' || port < 1024 || port > 65535)) {
      throw new Error(`提供 command 时必须同时提供有效 port（1024-65535）`);
    }
    if (!command && port !== undefined) {
      throw new Error(`提供 port 时必须同时提供 command`);
    }
    if (!command && cmdArgs && cmdArgs.length > 0) {
      throw new Error(`提供 args 时必须同时提供 command`);
    }
    if (command && access.local !== 'read' && access.local !== 'write') {
      throw new Error(
        `后端服务（command）需要 local 至少为 read（当前 local: ${LOCAL_LABEL[access.local]}）。请在 manifest.json 中设置 local: "read" 或 local: "write"。`,
      );
    }
    if (kind === 'plugin' && command) {
      throw new Error('插件不能带后端服务（command/args/port）。请改用 kind: "app"，或去掉 command。');
    }
    if (kind === 'plugin' && access.local === 'write') {
      throw new Error(
        '插件不能声明 local: "write"。小组件不能改仓库；请改用 kind: "app"，或把 local 设为 none/read。',
      );
    }
    if (kind === 'plugin') {
      parsePluginSurfaceArg(manifest.surface);
    }

    validateManifestInbox(manifest);

    validateAgentTools({
      agents,
      access,
      disableWebSearchTools: ctx.options.disableWebSearchTools ?? false,
    });

    const entryFile = resolvePaprEntryFile(manifest);
    const indexRelativePath = `${appDir}/${entryFile}`;
    let entryHtml = '';
    if (appScope !== 'global') {
      const diskHtml = await readAppTextFile(workspace(), indexRelativePath);
      if (diskHtml == null) {
        throw new Error(
          `找不到入口文件 ${indexRelativePath}。请先用 write 写入该文件，再调用 app_render({ appId: "${rawAppId}" })。`,
        );
      }
      entryHtml = diskHtml;
    }

    const registered = await registerAppWorkspace({
      appId: rawAppId,
      workspacePath: workspace(),
      manifestJson: JSON.stringify(manifest),
    }, () => !scope.aborted && !context?.signal?.aborted && !appChangedSince(rawAppId, reading));
    if (!registered) throw new DOMException('App registration cancelled', 'AbortError');
    scope.throwIfAborted();

    useAppRuntimeStore.getState().mountApp({
      appId: rawAppId,
      title,
      icon: normalizedIcon,
      html: '',
      filePath: indexRelativePath,
      command: command ?? undefined,
      args: cmdArgs ?? undefined,
      port: port ?? undefined,
      manifestJson: JSON.stringify(manifest),
      scope: appScope,
    });
    const runtime = useAppRuntimeStore.getState();
    if (kind === 'plugin') {
      if (runtime.openedAppId === rawAppId) runtime.closeAppModal();
      runtime.pinPlugin(rawAppId);
    } else {
      runtime.unpinPlugin(rawAppId);
    }

    const hasBackend = !!command;
    const pluginHint =
      '插件已显示。有 inbox 的插件默认停靠右侧栏；可改回浮窗。收起只隐藏、不会停用；Agent 仍可 app_publish。';
    return {
      appId: rawAppId,
      title,
      icon: normalizedIcon ?? null,
      filePath: indexRelativePath,
      bytes: new TextEncoder().encode(entryHtml).length,
      mounted: true,
      kind,
      scope: appScope,
      hasBackend,
      ...(kind === 'plugin' ? { pinned: true } : {}),
      ...(hasBackend
        ? {
            command,
            args: cmdArgs,
            port,
            hint: '应用已从磁盘打开并注册后端服务。用户点击"运行"启动后端后，可在管理面板点"打开"查看。后端进程运行在应用目录（.CodePapr/apps/<appId>/）下。修改文件后再次 app_render({ appId }) 即可刷新。',
          }
        : {
            hint:
              kind === 'plugin'
                ? pluginHint
                : '应用已从磁盘打开到应用管理面板。用户可点击"打开"查看。修改文件后再次 app_render({ appId }) 即可刷新。',
          }),
    };
  });

  const list = toolByName('app_list');
  const appMode = ctx.options.mode === 'app';
  const definition = appMode ? {
    ...list,
    description: list.description + ' 传 guide 时仅返回指定参考资料，不扫描应用。',
    parameters: {
      ...list.parameters,
      properties: { guide: { type: 'string', enum: Object.keys(APP_REFERENCE) } },
    },
  } : list;
  registry.register(definition, async (args: Record<string, unknown>, context) => {
    if (args.guide !== undefined) {
      const { guide } = args;
      if (!appMode || (guide !== 'sdk' && guide !== 'backend' && guide !== 'examples')) {
        throw new Error('App 模式支持 guide: sdk / backend / examples');
      }
      return APP_REFERENCE[guide];
    }
    const owner = appWorkspaceSignal();
    const workspacePath = workspace();
    const checkScope = () => {
      owner.throwIfAborted();
      context?.signal?.throwIfAborted();
    };
    checkScope();
    const storeApps = useAppRuntimeStore.getState().apps;
    const storeIds = new Set(storeApps.map((a) => a.appId));

    let diskApps: DiscoveredApp[] = [];
    const directories = new Map<string, string>();
    try {
      const discovered = await invoke<DiscoveredApp[]>('scan_workspace_apps', { workspacePath });
      for (const app of discovered) {
        if (app.appDir) directories.set(app.app_id, app.appDir);
      }
      diskApps = discovered.filter((d) => !storeIds.has(d.app_id));
    } catch { /* best-effort */ }

    checkScope();
    // Ground truth for running backends: the Rust process registry (survives
    // webview reloads). D-13: match via loopbackPreview (localhost/127.0.0.1/::1
    // 与大小写容错)——旧实现用 `http://localhost:<port>/` 字符串相等比对，
    // 后端登记的 preview_url 常是 127.0.0.1，app_list 因此漏判 running。
    let procs: PreviewProcess[] | undefined;
    try {
      const result = await invoke<PreviewProcess[]>('list_background_processes', appProcessScope(workspacePath));
      if (Array.isArray(result)) procs = result;
    } catch { /* best-effort */ }
    checkScope();
    const liveUrl = (port?: number | null, appDir?: string): string | null => {
      if (!procs) return null;
      const proc = findPreviewProcessForPort(procs, port, appDir);
      return proc ? processPreviewUrl(proc) ?? null : null;
    };

    function address(preferred: number | null | undefined, url: string | null) {
      const port = loopbackPort(url) ?? preferred ?? null;
      return { url, port, ...(preferred && port !== preferred ? { preferredPort: preferred } : {}) };
    }

    const fromStore = storeApps.map((app) => {
      const appDir = app.appDir ?? directories.get(app.appId);
      const url = procs
        ? liveUrl(app.port, appDir)
        : (app.pid && app.url) || null;
      const plugin = isPluginApp(app);
      const chrome = useAppRuntimeStore.getState().pluginChrome[app.appId];
      return {
        appId: app.appId,
        title: app.title,
        kind: plugin ? 'plugin' : 'app',
        hasBackend: !!(app.command && app.port),
        isRunning: !!url,
        pinned: useAppRuntimeStore.getState().pinnedPluginIds.includes(app.appId),
        enabled: plugin ? pluginIsEnabled(readAppManifest(app), chrome) : undefined,
        ...address(app.port, url),
        inbox: summarizeManifestInbox(readAppManifest(app)),
      };
    });
    const fromDisk = diskApps.map((d) => {
      const regUrl = liveUrl(d.port, d.appDir);
      const regRunning = regUrl !== null;
      const diskManifest = readAppManifest({ manifestJson: d.manifest_json ?? undefined });
      const plugin = diskManifest?.kind === 'plugin';
      return {
        appId: d.app_id,
        title: d.title,
        kind: plugin ? 'plugin' : 'app',
        hasBackend: !!(d.command && d.port),
        isRunning: regRunning,
        pinned: false,
        enabled: plugin ? pluginIsEnabled(diskManifest, undefined) : undefined,
        ...address(d.port, regUrl),
        inbox: summarizeManifestInbox(diskManifest),
      };
    });
    return [...fromStore, ...fromDisk];
  });

  registry.register(toolByName('app_start'), async (args: Record<string, unknown>, context) => {
    const appId = asString(args.appId, 'appId');
    const store = useAppRuntimeStore.getState();
    const app = store.apps.find((a) => a.appId === appId);
    if (!app) throw new Error(`应用 '${appId}' 不存在`);
    if (!app.command || !app.port) throw new Error(`应用 '${appId}' 没有后端服务`);
    if (app.pid) {
      // The dock may have been closed when the previous process exited.
      const scope = appWorkspaceSignal();
      const exited = await hasAppBackendExited(app);
      scope.throwIfAborted();
      context?.signal?.throwIfAborted();
      if (!useAppRuntimeStore.getState().apps.includes(app)) throw new Error('应用后端已变更，请重新选择');
      if (!exited) throw new Error(`应用 '${appId}' 后端已在运行 (pid: ${app.pid})`);
      store.setAppStopped(appId);
    }

    const { pid, url } = await launchAppBackend(
      { appId, command: app.command, args: app.args ?? [], port: app.port, manifestJson: app.manifestJson },
      workspace(),
      context?.signal,
    );
    return { appId, pid, url, started: true };
  });

  registry.register(toolByName('app_stop'), async (args: Record<string, unknown>, context) => {
    const scope = appWorkspaceSignal();
    const before = appCatalogRevision();
    const appId = asString(args.appId, 'appId');
    const store = useAppRuntimeStore.getState();
    const app = store.apps.find((a) => a.appId === appId);
    if (!app) throw new Error(`应用 '${appId}' 不存在`);

    // D-13：与 app_list 同一判定——webview reload 后 store 丢了 pid 但后端
    // 进程仍在 Rust 注册表里活着时，按 manifest.port 找回 pid 再停，
    // 不再误报「未在运行」。
    let pid = app.pid ?? null;
    const workspacePath = workspace();
    let processScope = app.processScope ?? appProcessScope(workspacePath);
    if (!pid && app.port) {
      try {
        const procs = await invoke<PreviewProcess[]>('list_background_processes', appProcessScope(workspacePath));
        let appDir = app.appDir;
        if (!appDir && procs.some((proc) => proc.appDir)) {
          // app_render 直接挂载的应用尚未扫描过目录。
          const discovered = await invoke<DiscoveredApp[]>('scan_workspace_apps', { workspacePath });
          appDir = discovered.find((item) => item.app_id === appId)?.appDir;
        }
        const found = findPreviewProcessForPort(procs, app.port, appDir);
        pid = found?.pid ?? null;
        processScope = appProcessScope(workspacePath, found?.startedAt);
      } catch {
        /* best-effort */
      }
    }
    if (!pid) throw new Error(`应用 '${appId}' 后端未在运行`);

    const targetPid = pid;
    await queueAppOperation(appId, async () => {
      scope.throwIfAborted();
      context?.signal?.throwIfAborted();
      if (appChangedSince(appId, before)) throw new Error('应用已变更，请重新选择');
      await stopAppBackendInQueue(app, 'app_stop-tool', { pid: targetPid, processScope });
    });
    scope.throwIfAborted();
    return { appId, stopped: true, pid };
  });

  registry.register(toolByName('app_delete'), async (args: Record<string, unknown>, context) => {
    const appId = asString(args.appId, 'appId');
    const store = useAppRuntimeStore.getState();
    const app = store.apps.find((a) => a.appId === appId);
    if (!app) throw new Error(`应用 '${appId}' 不存在`);

    // 工具定义承诺「会同时停止后端进程」：必须显式先停，不能只删文件——
    // 旧实现依赖 papr_delete_app 按 manifest.port 快照停进程，manifest 无
    // port/加载失败时后端进程变孤儿继续占端口，store 清空后再也看不到。
    await deleteWorkspaceApp(app, 'app_delete-tool', context?.signal);
    useAppRuntimeStore.getState().closeApp(appId);
    return { appId, deleted: true };
  });

  registry.register(toolByName('app_publish'), async (args: Record<string, unknown>, context) => {
    const scope = appWorkspaceSignal();
    const reading = appCatalogRevision();
    const rawAppId = asString(args.appId, 'appId');
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(rawAppId)) {
      throw new Error(
        `appId 必须是 kebab-case（仅小写字母、数字、连字符，1-63 字符），收到: ${rawAppId}`,
      );
    }
    const channel = asString(args.channel, 'channel');
    if (!APP_PUBLISH_CHANNEL_RE.test(channel)) {
      throw new Error(
        `channel 必须字母/数字开头，仅字母/数字/-/_，1-64 字符，收到: ${channel}`,
      );
    }
    if (args.payload === undefined || args.payload === null) {
      throw new Error('payload 必填，且必须是 JSON 值（对象/数组/字符串等）');
    }
    const payloadJson = JSON.stringify(args.payload);
    if (new TextEncoder().encode(payloadJson).length > APP_PUBLISH_MAX_PAYLOAD_BYTES) {
      throw new Error('payload 超过 256KB 上限：请拆分或摘要后再推送，不要把大文件内容塞进应用存储');
    }

    // 目标应用必须已存在（磁盘 manifest 为准，与 app_render 同一事实源）
    const manifestPath = `.CodePapr/apps/${rawAppId}/manifest.json`;
    const resolved = await resolveAppManifest(rawAppId, workspace());
    if (!resolved) {
      throw new Error(
        `找不到 ${manifestPath}。app_publish 只推送给已存在的应用——先在 App 模式用 write 写好 manifest.json 与页面并 app_render({ appId: "${rawAppId}" })。`,
      );
    }
    const { manifest } = resolved;

    // 启用态提示：已停用的插件仍允许落库（保留下次启用时回放历史的能力，见既有契约），
    // 但在结果里回一个 disabledTarget 标记 + 明确 warning，让模型知道「当前无人消费」，
    // 引导它提示用户去设置启用，而不是误以为推送已生效。
    const pluginDisabled =
      parsePaprKind(manifest) === 'plugin' &&
      !pluginIsEnabled(manifest, useAppRuntimeStore.getState().pluginChrome[rawAppId]);

    // inbox 契约：声明了 inbox 的应用只接受已声明频道；报错带出全部可用频道
    // 与描述，LLM 可自我纠正重发。未声明 inbox 的应用不限制（向后兼容）。
    const inbox = manifest.inbox;
    if (inbox && typeof inbox === 'object' && !Array.isArray(inbox)) {
      if (!Object.prototype.hasOwnProperty.call(inbox, channel)) {
        const available = Object.entries(inbox)
          .map(([name, def]) => {
            const description = def && typeof def.description === 'string' ? def.description : '';
            return `  - ${name}${description ? `：${description}` : ''}`;
          })
          .join('\n');
        throw new Error(
          `应用 '${rawAppId}' 未声明频道 '${channel}'。可用频道：\n${available || '  （无）'}\n请按 manifest inbox 的 description/example 形状重新推送。`,
        );
      }
    }

    // 数据面：Rust 原子追加（进程锁 + BEGIN IMMEDIATE，并发不丢事件）。
    // app db 随 workspace 打开已注册（App.tsx 扫描恢复），无需先 app_render。
    const { seq, ts } = await queueAppOperation(rawAppId, async () => {
      scope.throwIfAborted();
      context?.signal?.throwIfAborted();
      if (appChangedSince(rawAppId, reading)) throw new Error('应用已变更，请重新选择');
      return invoke<{ seq: number; ts: number }>('papr_inbox_append', {
        appId: rawAppId, channel, payload: args.payload,
      });
    });
    scope.throwIfAborted();

    // 通知面：已挂载则实时送达（SDK papr.events.on）；未挂载则落库 + 进入
    // appChannelHub 短队列，应用随后挂载（含下面 reveal-on-publish 自动打开）
    // 并在 papr://app-ready 时补发。
    const delivered = postAppEvent(rawAppId, { channel, seq, ts, payload: args.payload });

    let autoOpened = false;
    if (parsePaprKind(manifest) === 'plugin') {
      const runtime = useAppRuntimeStore.getState();
      if (
        shouldRevealOnPublish(
          manifest,
          runtime.pluginChrome[rawAppId],
          runtime.pinnedPluginIds.includes(rawAppId),
        )
      ) {
        runtime.pinPlugin(rawAppId);
        autoOpened = true;
      }
    }

    return {
      appId: rawAppId,
      channel,
      seq,
      delivered,
      ...(delivered ? {} : { queued: true }),
      ...(autoOpened ? { autoOpened: true } : {}),
      ...(pluginDisabled ? { disabledTarget: true } : {}),
      hint: pluginDisabled
        ? `插件 '${rawAppId}' 当前已停用：事件已落库（下次启用可回放），但现在无人实时消费。请提示用户在「设置 → 插件」中启用后再看效果；不要因此改推其他频道或插件。`
        : delivered
        ? '已实时推送到挂载中的应用（papr.events.on 收到事件）。'
        : autoOpened
        ? `应用原本未挂载，但本次推送已自动打开它；事件已排队，应用加载完成时将通过 papr.events.on 实时送达，用户即刻可见。不要向用户声称「看不到实时推送」。`
        : `事件已写入应用存储（papr.db 键 inbox:${channel}）并排队等待实时通道：约 30 秒内应用被打开/挂载即会收到 papr.events.on 实时事件，之后打开则靠历史回放。当前无已挂载实例。`,
    };
  });

}

export { launchAppBackend, syncRunningBackendsToAccess, type AppLaunchTarget } from './appBackendLaunch';
