import type { MarketMCPListing } from '../utils/mcpMarketTypes';
import { normalizeMcpServer, sanitizeMcpToolPart, type McpServerConfig } from '../utils/mcpTypes';
import { formatRegistryFields, formatTransportHeaders } from './mcpMarketApi';

function normalizedId(listing: MarketMCPListing): string {
  return sanitizeMcpToolPart(listing.id || listing.name).toLowerCase();
}

export function isListingInstalled(ids: Set<string>, listing: MarketMCPListing): boolean {
  return (!!listing.id && ids.has(listing.id)) || ids.has(normalizedId(listing));
}

/** 旧版把点、斜杠都换成下划线，结果可能撞名。只在连接目标一致时沿用原 ID。 */
export function findInstalledServer(
  servers: McpServerConfig[],
  listing: MarketMCPListing,
): McpServerConfig | undefined {
  const id = normalizedId(listing);
  const exact = servers.find(server => server.id === id || server.id === listing.id);
  if (exact || listing.source !== 'official') return exact;
  const legacy = sanitizeMcpToolPart(listing.name.replace(/[./]/g, '_')).toLowerCase();
  return servers.find(server => {
    if (server.id !== legacy || server.transport !== listing.transport.type) return false;
    if (server.transport !== 'stdio') return Boolean(listing.url) && server.url === listing.url.trim();
    return Boolean(listing.command && listing.args) &&
      server.command === listing.command.trim() && server.args === listing.args.trim();
  });
}

export function listingToServerConfig(listing: MarketMCPListing): McpServerConfig {
  // N20：id 消毒统一交给 normalizeMcpServer（sanitizeMcpToolPart + lowercase），
  // 与已安装判定同源，杜绝特殊字符服务安装后仍显示"未安装"。
  const baseId = listing.id || listing.name;

  const env = formatRegistryFields(listing.envVars, 'env');

  const desc = listing.needsManualConfig
    ? `${listing.description}\n\n⚠ ${listing.manualConfigNote}`
    : listing.description;

  const hasCommand = !!(listing.command && listing.command.trim());
  const hasUrl = !!(listing.url && listing.url.trim());
  const derivedTransport = listing.transport?.type === 'sse' || listing.transport?.type === 'streamable-http'
    ? listing.transport.type
    : 'stdio';

  // For manual-config servers with no command and no URL, use streamable-http as
  // placeholder to avoid "stdio command is required" on Test. User changes it in MCP Settings.
  const transport = listing.needsManualConfig && !hasCommand && !hasUrl
    ? 'streamable-http'
    : derivedTransport;

  const isRemote = transport === 'streamable-http' || transport === 'sse';
  const hasRequiredEnv = env.missingRequired;
  const needsAuth = listing.envVars.some((ev) => ev.isRequired && (ev.isSecret || /key|token|secret|password|auth/i.test(ev.name)));
  const isSearch = listing.categories.includes('search');

  return normalizeMcpServer({
    id: baseId,
    name: listing.title || listing.name.split('/').pop() || listing.name,
    description: desc,
    // 搜索类不自动 enable：hasEnabledMcpSearch 会关掉内置 websearch。
    enabled: isRemote && hasUrl && !listing.needsManualConfig && !hasRequiredEnv && !needsAuth && !isSearch,
    category: listing.categories[0] || 'custom',
    transport,
    command: listing.command || '',
    args: listing.args || '',
    url: listing.url || '',
    env: env.text,
    headers: formatTransportHeaders(listing.transport?.headers),
    // 空 = 发现全部工具；read-only 仍拦截变更。不要用 *，那会被当成显式放行写工具。
    allowedTools: '',
    deniedTools: '',
    permissionMode: 'read-only',
    timeoutSeconds: 60,
  });
}
