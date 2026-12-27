import { invoke } from '@tauri-apps/api/core';
import { ToolRegistry } from '@codepapr/core';
import type { IImageContent, IToolDefinition } from '@codepapr/types';
import {
  buildMcpToolName,
  createMcpSettingsCacheKey,
  mcpToolInfoToDefinition,
  parseMcpToolName,
  parseMcpEnv,
  parseMcpHeaders,
  splitMcpArgs,
  type McpCallToolResult,
  type McpListToolsResult,
  type McpToolInfo,
  type McpServerConfig,
  type McpServerStatus,
  type McpSettings,
  type McpTestServerResult,
} from '../utils/mcpTypes';
import { cacheGet, cacheSet, cacheRemove } from '../utils/cacheStorage';
import { persistChatImage } from '../utils/chatImageStore';

export {
  disposeMcpConfirmListener,
  initMcpConfirmListener,
  setMcpConfirmHandler,
  type McpConfirmHandler,
  type McpConfirmRequest,
} from './mcpConfirmListener';

interface NativeMcpServerConfig {
  id: string;
  name: string;
  enabled: boolean;
  category: string;
  transport: string;
  command: string;
  args: string[];
  url: string;
  env: Record<string, string>;
  headers: Record<string, string>;
  allowedTools: string[];
  deniedTools: string[];
  forceMutating: string[];
  forceReadonly: string[];
  permissionMode: string;
  requireConfirmation: boolean;
  timeoutSeconds: number;
}

interface NativeMcpSettings {
  enabled: boolean;
  exposeTools: boolean;
  resultMaxBytes: number;
  servers: NativeMcpServerConfig[];
}

const MCP_TOOL_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

interface McpToolCacheEntry {
  cacheKey: string;
  tools: McpToolInfo[];
  errors: McpListToolsResult['errors'];
  updatedAt: number;
  expiresAt: number;
}

const MCP_TOOL_CACHE_KEY = 'codepapr.mcp.toolCache.v1';
const MCP_TOOL_NAME_MAP_KEY = 'codepapr.mcp.toolNameMap.v1';
let memoryToolCache: McpToolCacheEntry | null = null;
let cacheRevision = 0;
let readPublishedSettings: (() => McpSettings) | undefined;

/** 旧回合可以继续聊天，但不能用它持有的旧凭据重新发布已撤销的连接。 */
export function setMcpSettingsResolver(read: () => McpSettings): void {
  readPublishedSettings = read;
}

function isPublished(settings: McpSettings): boolean {
  const current = readPublishedSettings?.();
  return !current || current === settings || JSON.stringify(current) === JSON.stringify(settings);
}

/** Bidirectional mapping: displayName -> { serverId, toolName }.
 *  Persisted to cacheStorage so it survives page refresh. */
const toolNameMap = new Map<string, { serverId: string; toolName: string }>();
let toolNameMapLoaded = false;

async function ensureToolNameMapLoaded(): Promise<void> {
  if (toolNameMapLoaded) return;
  const revision = cacheRevision;
  toolNameMapLoaded = true;
  const stored = await cacheGet<Array<[string, { serverId: string; toolName: string }]>>(MCP_TOOL_NAME_MAP_KEY);
  if (revision !== cacheRevision) return;
  if (Array.isArray(stored)) {
    for (const [key, value] of stored) {
      if (!toolNameMap.has(key)) {
        toolNameMap.set(key, value);
      }
    }
  }
}

async function persistToolNameMap(): Promise<void> {
  const entries = Array.from(toolNameMap.entries());
  await cacheSet(MCP_TOOL_NAME_MAP_KEY, entries);
}

function isCacheExpired(entry: McpToolCacheEntry): boolean {
  return Date.now() >= entry.expiresAt;
}

function splitPatterns(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function toNativeServerConfig(server: McpServerConfig): NativeMcpServerConfig {
  return {
    id: server.id,
    name: server.name,
    enabled: server.enabled,
    category: server.category,
    transport: server.transport,
    command: server.command,
    args: splitMcpArgs(server.args),
    url: server.url,
    env: parseMcpEnv(server.env),
    headers: parseMcpHeaders(server.headers),
    allowedTools: splitPatterns(server.allowedTools),
    deniedTools: splitPatterns(server.deniedTools),
    forceMutating: splitPatterns(server.forceMutating),
    forceReadonly: splitPatterns(server.forceReadonly),
    permissionMode: server.permissionMode,
    requireConfirmation: server.requireConfirmation,
    timeoutSeconds: server.timeoutSeconds,
  };
}

function toNativeSettings(settings: McpSettings): NativeMcpSettings {
  return {
    enabled: settings.enabled,
    exposeTools: settings.exposeTools,
    resultMaxBytes: settings.resultMaxBytes,
    servers: settings.servers.map(toNativeServerConfig),
  };
}

async function readPersistedToolCache(): Promise<McpToolCacheEntry | null> {
  if (memoryToolCache && !isCacheExpired(memoryToolCache)) {
    return memoryToolCache;
  }
  const revision = cacheRevision;
  const cached = await cacheGet<McpToolCacheEntry>(MCP_TOOL_CACHE_KEY);
  if (!cached || revision !== cacheRevision) return null;
  // 老版本 cacheKey 直接包含 MCP 连接参数。读到时清理，网络不可用时也不保留。
  if (!/^[a-f0-9]{64}$/.test(cached.cacheKey) || !Array.isArray(cached.tools) ||
      !Array.isArray(cached.errors) || !Number.isFinite(cached.expiresAt) || isCacheExpired(cached)) {
    await cacheRemove(MCP_TOOL_CACHE_KEY);
    return null;
  }
  memoryToolCache = cached;
  return cached;
}

async function writeStoredToolCache(entry: McpToolCacheEntry): Promise<void> {
  memoryToolCache = entry;
  await cacheSet(MCP_TOOL_CACHE_KEY, entry, MCP_TOOL_CACHE_TTL_MS);
}

export async function clearMcpToolDefinitionCache(): Promise<void> {
  cacheRevision++;
  memoryToolCache = null;
  toolNameMap.clear();
  toolNameMapLoaded = false;
  await cacheRemove(MCP_TOOL_CACHE_KEY);
  await cacheRemove(MCP_TOOL_NAME_MAP_KEY);
}

function hydrateToolNameMapFromTools(tools: McpToolInfo[]): void {
  for (const tool of tools) {
    toolNameMap.set(buildMcpToolName(tool.serverId, tool.toolName), {
      serverId: tool.serverId,
      toolName: tool.toolName,
    });
  }
  toolNameMapLoaded = true;
  void persistToolNameMap();
}

async function listMcpTools(settings: McpSettings, refresh = false): Promise<McpListToolsResult> {
  const revision = cacheRevision;
  const current = () => revision === cacheRevision && isPublished(settings);
  const empty = { tools: [], errors: [] };
  if (!settings.enabled || !settings.exposeTools || !current()) return empty;

  const cacheKey = createMcpSettingsCacheKey(settings);
  if (!refresh) {
    const cached = await readPersistedToolCache();
    if (!current()) return empty;
    if (cached?.cacheKey === cacheKey) {
      hydrateToolNameMapFromTools(cached.tools);
      try {
        await invoke('mcp_update_settings', { settings: toNativeSettings(settings) });
      } catch {
        // best-effort
      }
      return current() ? { tools: cached.tools, errors: cached.errors } : empty;
    }
  }

  const result = await invoke<McpListToolsResult>('mcp_list_tools', {
    settings: toNativeSettings(settings),
    refresh,
  });
  if (!current()) return empty;
  // 失败消息可能包含连接信息，且不完整的结果不应覆盖上一次有效目录。
  if (!result.errors.length) {
    const now = Date.now();
    await writeStoredToolCache({ cacheKey, tools: result.tools, errors: [], updatedAt: now, expiresAt: now + MCP_TOOL_CACHE_TTL_MS });
    if (!current()) return empty;
  }
  hydrateToolNameMapFromTools(result.tools);
  return result;
}

export async function listMcpServerStatus(settings: McpSettings): Promise<McpServerStatus[]> {
  return await invoke<McpServerStatus[]>('mcp_list_status', {
    settings: toNativeSettings(settings),
  });
}

export async function syncMcpSettings(settings: McpSettings): Promise<void> {
  await invoke('mcp_update_settings', { settings: toNativeSettings(settings) });
  await clearMcpToolDefinitionCache();
}

/** 使用独立连接检查所选草稿，不向运行时发送其他服务的配置或改写工具缓存。 */
export async function previewMcpDraft(settings: McpSettings, serverId: string): Promise<McpListToolsResult> {
  const server = settings.servers.find(item => item.id === serverId);
  if (!server?.enabled) throw new Error('MCP server is disabled');
  return invoke<McpListToolsResult>('mcp_preview_draft', {
    serverId,
    settings: toNativeSettings({ ...settings, servers: [server] }),
  });
}

export async function disconnectAllMcpServers(): Promise<number> {
  const count = await invoke<number>('mcp_disconnect_all');
  await clearMcpToolDefinitionCache();
  return count;
}

export async function mcpHealthCheck(): Promise<string[]> {
  return await invoke<string[]>('mcp_health_check');
}

let healthCheckTimer: ReturnType<typeof setInterval> | null = null;

export function startMcpHealthCheck(intervalMs = 30_000, onPruned?: (serverIds: string[]) => void): void {
  stopMcpHealthCheck();
  healthCheckTimer = setInterval(async () => {
    try {
      const pruned = await mcpHealthCheck();
      if (pruned.length > 0 && onPruned) {
        onPruned(pruned);
      }
    } catch {
      // best-effort
    }
  }, intervalMs);
}

export function stopMcpHealthCheck(): void {
  if (healthCheckTimer) {
    clearInterval(healthCheckTimer);
    healthCheckTimer = null;
  }
}

export interface McpToolPreviewItem {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpPreviewResult {
  success: boolean;
  url: string;
  serverName: string;
  toolCount: number;
  tools: McpToolPreviewItem[];
  message: string;
}

export async function previewMcpServer(
  url: string,
  transport: string,
  timeoutSeconds?: number,
): Promise<McpPreviewResult> {
  return await invoke<McpPreviewResult>('mcp_preview_server', {
    url,
    transport,
    timeoutSeconds: timeoutSeconds ?? 60,
  });
}

export async function testMcpServer(settings: McpSettings, serverId: string): Promise<McpTestServerResult> {
  const server = settings.servers.find((s) => s.id === serverId);
  if (server && !server.enabled) {
    return {
      serverId,
      serverName: server.name,
      success: false,
      toolCount: 0,
      filteredCount: 0,
      message: 'Server is disabled — enable it and configure the transport before testing.',
    };
  }
  return await invoke<McpTestServerResult>('mcp_test_server', {
    settings: toNativeSettings(settings),
    serverId,
  });
}

export async function disconnectMcpServer(settings: McpSettings, serverId: string): Promise<number> {
  const count = await invoke<number>('mcp_disconnect_server', {
    settings: toNativeSettings(settings),
    serverId,
  });
  await invalidateServerToolCache(serverId);
  return count;
}

async function invalidateServerToolCache(serverId: string): Promise<void> {
  // 缓存键覆盖整个配置，删减服务器后不能继续按完整配置命中。
  cacheRevision++;
  memoryToolCache = null;
  await cacheRemove(MCP_TOOL_CACHE_KEY);
  await ensureToolNameMapLoaded();
  for (const [displayName, mapping] of toolNameMap) {
    if (mapping.serverId === serverId) {
      toolNameMap.delete(displayName);
    }
  }
  await persistToolNameMap();
}

async function resolveOriginalToolName(displayName: string): Promise<{ serverId: string; toolName: string } | null> {
  await ensureToolNameMapLoaded();

  const mapped = toolNameMap.get(displayName);
  if (mapped) return mapped;

  if (!parseMcpToolName(displayName)) return null;

  const cached = await readPersistedToolCache();
  const fromCache = cached?.tools.find((tool) => buildMcpToolName(tool.serverId, tool.toolName) === displayName);
  if (fromCache) {
    const resolved = { serverId: fromCache.serverId, toolName: fromCache.toolName };
    toolNameMap.set(displayName, resolved);
    void persistToolNameMap();
    return resolved;
  }

  throw new Error(`MCP tool mapping missing for '${displayName}'. Refresh MCP tools and retry.`);
}

function extractMcpImages(result: unknown): { result: unknown; images: IImageContent[] } {
  const images: IImageContent[] = [];
  if (!result || typeof result !== 'object') return { result, images };
  const content = (result as { content?: unknown[] }).content;
  if (!Array.isArray(content)) return { result, images };
  // __images 已携带本轮所需原图。保留原顺序和元数据，避免工具正文再次存储 base64。
  const stripped = content.map((item: unknown) => {
    if (!item || typeof item !== 'object') return item;
    const record = item as Record<string, unknown>;
    if (record.type !== 'image' || typeof record.data !== 'string' || !record.data) return item;
    const { data, ...metadata } = record;
    const mediaType = typeof record.mimeType === 'string' ? record.mimeType
      : typeof record.mediaType === 'string' ? record.mediaType : 'image/png';
    images.push({ mediaType, data });
    return metadata;
  });
  return { result: { ...result, content: stripped }, images };
}

async function callMcpTool(
  settings: McpSettings,
  displayName: string,
  args: Record<string, unknown>,
  workspacePath?: string,
  signal?: AbortSignal,
): Promise<McpCallToolResult & { __images?: IImageContent[] }> {
  const ensureCurrent = () => {
    signal?.throwIfAborted();
    if (!isPublished(settings)) throw new Error('MCP settings changed. Retry with the current settings.');
  };
  ensureCurrent();
  const resolved = await resolveOriginalToolName(displayName);
  ensureCurrent();
  if (!resolved) {
    throw new Error(`Invalid MCP tool name: ${displayName}`);
  }

  await validateToolArguments(displayName, args);
  ensureCurrent();

  const raw = await invoke<McpCallToolResult>('mcp_call_tool', {
    serverId: resolved.serverId,
    toolName: resolved.toolName,
    arguments: args,
    settings: toNativeSettings(settings),
  });

  signal?.throwIfAborted();
  const { result, images } = extractMcpImages(raw.result);
  if (images.length > 0) {
    // MCP 生成类图片没有源文件可引用：落盘 .CodePapr/chat-images/ 换得
    // path（persistChatImage 保留 data 供当轮视觉；转录持久化时 data 由
    // redactImagePayloadsForTranscript 置空，只留路径引用）。
    const persisted = workspacePath
      ? await Promise.all(images.map((image) => persistChatImage(workspacePath, image)))
      : images;
    return {
      ...raw,
      result,
      __images: persisted,
    };
  }

  return raw;
}

async function validateToolArguments(displayName: string, args: Record<string, unknown>): Promise<void> {
  const cached = await readPersistedToolCache();
  if (!cached) return;
  const tool = cached.tools.find((t) => buildMcpToolName(t.serverId, t.toolName) === displayName);
  if (!tool?.inputSchema) return;

  const schema = tool.inputSchema as Record<string, unknown>;
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  const properties = (schema.properties && typeof schema.properties === 'object')
    ? (schema.properties as Record<string, Record<string, unknown>>)
    : {};

  const missing = required.filter((key) => args[key] === undefined || args[key] === null);
  if (missing.length > 0) {
    throw new Error(`MCP tool '${displayName}' missing required arguments: ${missing.join(', ')}`);
  }

  for (const [key, value] of Object.entries(args)) {
    const propSchema = properties[key];
    if (!propSchema || value === undefined || value === null) continue;
    const expectedType = propSchema.type as string | undefined;
    if (!expectedType) continue;
    const actualType = Array.isArray(value) ? 'array' : typeof value;
    const typeMap: Record<string, string> = { string: 'string', number: 'number', boolean: 'boolean', object: 'object', array: 'array' };
    if (typeMap[expectedType] && actualType !== typeMap[expectedType]) {
      throw new Error(`MCP tool '${displayName}' argument '${key}' expects type '${expectedType}' but got '${actualType}'`);
    }
  }
}

export async function loadMcpToolDefinitions(settings: McpSettings, options: { refresh?: boolean } = {}): Promise<{
  definitions: IToolDefinition[];
  toolMappings: Array<{ serverId: string; toolName: string; displayName: string }>;
  errors: McpListToolsResult['errors'];
}> {
  const result = await listMcpTools(settings, options.refresh === true);
  const definitions: IToolDefinition[] = [];
  const toolMappings: Array<{ serverId: string; toolName: string; displayName: string }> = [];

  for (const tool of result.tools) {
    const definition = mcpToolInfoToDefinition(tool);
    definitions.push(definition);
    toolMappings.push({
      serverId: tool.serverId,
      toolName: tool.toolName,
      displayName: definition.name,
    });
  }

  return { definitions, toolMappings, errors: result.errors };
}

export function registerMcpTools(
  registry: ToolRegistry,
  settings: McpSettings,
  definitions: IToolDefinition[],
  toolMappings?: Array<{ serverId: string; toolName: string; displayName: string }>,
  workspacePath?: string
): void {
  if (!settings.enabled || !settings.exposeTools || !isPublished(settings)) return;

  const activeServerIds = new Set(settings.servers.filter((s) => s.enabled).map((s) => s.id));
  for (const [displayName, mapping] of toolNameMap) {
    if (!activeServerIds.has(mapping.serverId)) {
      toolNameMap.delete(displayName);
    }
  }

  if (toolMappings && toolMappings.length > 0) {
    for (const mapping of toolMappings) {
      toolNameMap.set(mapping.displayName, { serverId: mapping.serverId, toolName: mapping.toolName });
    }
    void persistToolNameMap();
  }

  toolNameMapLoaded = true;

  for (const definition of definitions) {
    try {
      registry.register(definition, async (args, context) => {
        return await callMcpTool(settings, definition.name, args, workspacePath, context?.signal);
      });
    } catch {
      // 单个工具注册失败（如重名）不能中断整批注册——旧实现直接抛出，
      // 一个碰撞工具导致其余全部 MCP 工具不可用。跳过并继续。
      console.warn(`[CodePapr] MCP 工具注册失败，跳过: ${definition.name}`);
    }
  }
}
