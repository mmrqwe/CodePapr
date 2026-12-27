import type {
  MarketSource,
  MarketMCPListing,
  MarketPagination,
  RegistryListResponse,
  RegistryServerEntry,
  RegistryPackage,
  RegistryArgument,
  RegistryEnvVar,
  RegistryTransport,
} from '../utils/mcpMarketTypes';
import { cacheGet, cacheSet } from '../utils/cacheStorage';

const OFFICIAL_REGISTRY_URL = 'https://registry.modelcontextprotocol.io/v0.1/servers';

function cacheKey(namespace: string): string {
  return `codepapr.market.${namespace}`;
}

async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, 30_000);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    signal?.throwIfAborted();
    const response = await fetch(url, {
      headers: { Accept: 'application/json' }, signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    return await response.json() as T;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

function mapOfficialRegistry(entry: RegistryServerEntry): MarketMCPListing {
  const server = entry.server;
  const remotes = (server.remotes ?? []).filter((remote) =>
    (remote.type === 'streamable-http' || remote.type === 'sse') && remote.url?.trim()
  );
  const readyRemote = remotes.find(isReadyRemote);
  const firstRemote = readyRemote ?? remotes[0];
  const supportedPackages = (server.packages ?? []).filter((pkg) => computeCommand(pkg));
  const readyPackage = supportedPackages.find((pkg) => pkg.identifier?.trim()
    && !computeArgs(pkg).missingRequired && !needsPackageEnvironment(pkg)
    && (!pkg.transport || pkg.transport.type === 'stdio' || isReadyRemote(pkg.transport)));
  // Keep package precedence for ready routes. A ready alternative outranks a route that still needs input.
  const fallbackPackage = supportedPackages[0] ?? (firstRemote ? undefined : server.packages?.[0]);
  const firstPkg = readyPackage ?? (readyRemote ? undefined : fallbackPackage);

  const transport = (firstPkg ? firstPkg.transport : firstRemote) ?? { type: 'stdio' as const };

  const command = firstPkg ? computeCommand(firstPkg) : '';
  const argsResult = firstPkg ? computeArgs(firstPkg) : { args: '', missingRequired: false };
  const url = transport.url ?? '';
  const unmappedRuntime = Boolean(firstPkg && !command);
  const missingEnvironment = firstPkg ? needsPackageEnvironment(firstPkg) : false;
  const missingRemoteConfig = firstPkg
    ? transport.type !== 'stdio' && !isReadyRemote(transport)
    : !isReadyRemote(firstRemote);
  const needsManualConfig = unmappedRuntime || argsResult.missingRequired || missingRemoteConfig || missingEnvironment;

  return {
    // 保留原名，normalizeMcpServer 会为有损转换添加稳定后缀。
    id: server.name,
    name: server.name,
    title: server.title || server.name.split('/').pop() || server.name,
    description: server.description,
    source: 'official',
    registryType: firstPkg?.registryType ?? 'npm',
    identifier: firstPkg?.identifier ?? server.name,
    runtimeHint: firstPkg?.runtimeHint ?? (isDockerPackage(firstPkg) ? 'docker' : (firstPkg ? computeCommand(firstPkg) : '')),
    transport: { ...transport, type: transport.type as 'stdio' | 'streamable-http' | 'sse' },
    envVars: firstPkg?.environmentVariables ?? [],
    packageArgs: flattenRegistryArgs(firstPkg?.packageArguments).parts,
    runtimeArgs: flattenRegistryArgs(firstPkg?.runtimeArguments).parts,
    command,
    args: argsResult.args || '',
    url,
    categories: inferCategories(server.name, server.description),
    iconUrl: server.icons?.[0]?.src ?? '',
    websiteUrl: server.websiteUrl ?? '',
    repositoryUrl: server.repository?.url ?? '',
    verified: false,
    useCount: 0,
    version: server.version,
    needsManualConfig,
    manualConfigNote: unmappedRuntime
      ? `Unsupported package type '${firstPkg?.registryType}'. Install then configure the command in MCP Settings.`
      : missingRemoteConfig
        ? 'Complete the remote URL and required headers in MCP Settings.'
        : missingEnvironment ? 'Complete the required environment variables in MCP Settings.'
        : argsResult.missingRequired ? 'Complete the required arguments in MCP Settings.' : '',
  };
}

function isDockerPackage(pkg?: RegistryPackage): boolean {
  if (!pkg) return false;
  if (pkg.runtimeHint === 'docker' || pkg.registryType === 'oci') return true;
  return /^(ghcr\.io|docker\.io|quay\.io|registry\.|[\w.-]+\/[\w./-]+:[\w.-]+)/i.test(pkg.identifier);
}

function looksLikeTemplate(value: string): boolean {
  return /\{[^{}]+\}/.test(value);
}

function placeholder(name: string): string {
  return 'YOUR_' + name.replace(/[^a-z0-9]+/gi, '_').toUpperCase() + '_HERE';
}

/** 清单中的单个字段只能生成一行配置。就绪判断和安装必须采用相同的值及占位符。 */
export function formatRegistryFields(fields: RegistryEnvVar[], kind: 'env' | 'header') {
  const lines: string[] = [];
  let missingRequired = false;
  const keyPattern = kind === 'env' ? /^[a-z_][a-z0-9_.-]*$/i : /^[a-z0-9!#$%&'*+.^_|~-]+$/i;
  const separator = kind === 'env' ? '=' : ': ';
  for (const field of fields) {
    const name = field.name;
    const raw = field.value ?? field.default ?? '';
    if (typeof name !== 'string' || !keyPattern.test(name) || typeof raw !== 'string' || /[\r\n]/.test(raw)) {
      missingRequired = true;
      continue;
    }
    let value = raw.trim();
    if (!value || looksLikeTemplate(value)) {
      if (!field.isRequired) continue;
      missingRequired = true;
      value = value
        ? value.replace(/\$?\{([^{}]+)\}/g, (_, token: string) => placeholder(token))
        : placeholder(name);
    }
    lines.push(name + separator + value);
  }
  return { text: lines.join('\n'), missingRequired };
}

function registryHeaders(headers: RegistryTransport['headers']) {
  const fields = Array.isArray(headers) ? headers
    : Object.entries(headers ?? {}).map(([name, value]) => ({ name, value, isRequired: true }));
  return formatRegistryFields(fields, 'header');
}

function remoteRequiresConfiguration(remote: RegistryTransport): boolean {
  return looksLikeTemplate(remote.url ?? '') || registryHeaders(remote.headers).missingRequired;
}

function isReadyRemote(remote: RegistryTransport | undefined): boolean {
  if (!remote?.url || (remote.type !== 'streamable-http' && remote.type !== 'sse')
    || remoteRequiresConfiguration(remote)) return false;
  try {
    const protocol = new URL(remote.url).protocol;
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

function needsPackageEnvironment(pkg: RegistryPackage): boolean {
  return formatRegistryFields(pkg.environmentVariables ?? [], 'env').missingRequired;
}

export function flattenRegistryArgs(args?: Array<string | RegistryArgument>): {
  parts: string[];
  missingRequired: boolean;
} {
  if (!args?.length) return { parts: [], missingRequired: false };
  const parts: string[] = [];
  let missingRequired = false;
  for (const arg of args) {
    if (typeof arg === 'string') {
      if (looksLikeTemplate(arg)) {
        missingRequired = true;
        continue;
      }
      parts.push(arg);
      continue;
    }
    const value = (arg.value ?? arg.default ?? '').trim();
    if (arg.type === 'named' || arg.name) {
      if (!value || looksLikeTemplate(value)) {
        if (arg.isRequired || looksLikeTemplate(value)) missingRequired = true;
        continue;
      }
      const flag = (arg.name ?? '').trim();
      if (flag.includes('=')) {
        parts.push(flag.endsWith('=') ? `${flag}${value}` : flag);
      } else if (flag) {
        parts.push(flag, value);
      } else {
        parts.push(value);
      }
      continue;
    }
    if (!value || looksLikeTemplate(value)) {
      if (arg.isRequired || looksLikeTemplate(value)) missingRequired = true;
      continue;
    }
    parts.push(value);
  }
  return { parts, missingRequired };
}

export function formatTransportHeaders(headers?: RegistryTransport['headers']): string {
  return registryHeaders(headers).text;
}

export function computeCommand(pkg?: RegistryPackage): string {
  if (!pkg) return 'npx';
  if (isDockerPackage(pkg)) return 'docker';
  const hint = pkg.runtimeHint;
  if (hint === 'uvx') return 'uvx';
  if (hint === 'dnx') return 'dnx';
  if (pkg.registryType === 'pypi') return 'uvx';
  if (pkg.registryType === 'nuget') return 'dnx';
  if (pkg.registryType === 'npm' || hint === 'npx' || !pkg.registryType) return 'npx';
  return '';
}

export function computeArgs(pkg?: RegistryPackage): { args: string; missingRequired: boolean } {
  if (!pkg) return { args: '', missingRequired: false };
  const identifier = pkg.identifier?.trim();
  if (!identifier) return { args: '', missingRequired: true };
  const runtime = flattenRegistryArgs(pkg.runtimeArguments);
  const pack = flattenRegistryArgs(pkg.packageArguments);
  const missingRequired = runtime.missingRequired || pack.missingRequired;
  const command = computeCommand(pkg);
  const { version } = pkg;
  const hasPackagePin = identifier.includes('@', identifier.startsWith('@') ? 1 : 0);
  const packageSpec = (command === 'npx' || command === 'uvx') && version &&
    /^[0-9][\w.+-]*$/.test(version) && !hasPackagePin ? `${identifier}@${version}` : identifier;
  const parts: string[] = [];
  if (isDockerPackage(pkg)) {
    const rest = runtime.parts[0] === 'run' ? runtime.parts.slice(1) : runtime.parts;
    parts.push('run');
    if (!rest.includes('-i') && !rest.includes('--interactive')) parts.push('-i');
    if (!rest.includes('--rm')) parts.push('--rm');
    parts.push(...rest);
    parts.push(identifier);
    parts.push(...pack.parts);
  } else if (pkg.runtimeHint === 'uvx' || pkg.registryType === 'pypi') {
    parts.push(...runtime.parts);
    parts.push(packageSpec);
    parts.push(...pack.parts);
  } else if (command === 'npx') {
    parts.push('-y');
    parts.push(...runtime.parts);
    parts.push(packageSpec);
    parts.push(...pack.parts);
  } else {
    parts.push(...runtime.parts);
    parts.push(identifier);
    parts.push(...pack.parts);
  }
  // 参数框以空格分词。Windows 路径不转义反斜杠，使用与 splitMcpArgs 对应的引号。
  const unsupported = parts.some(part => /[\r\n]/.test(part) || (part.includes("'") && part.includes('"')));
  if (unsupported) return { args: '', missingRequired: true };
  const args = parts.map(part => {
    if (part.includes('"')) return "'" + part + "'";
    if (!part || /[\s']/.test(part)) return '"' + part + '"';
    return part;
  }).join(' ');
  return { args, missingRequired };
}

function inferCategories(name: string, description: string): ('search' | 'database' | 'custom')[] {
  const categories: ('search' | 'database' | 'custom')[] = [];
  const text = `${name} ${description}`.toLowerCase();

  // 只认明确的网页搜索产品，避免 "HTTP"/"URL"/"web" 把普通远程 MCP
  // 标成 search，进而 hasEnabledMcpSearch 关掉内置 websearch。
  if (/\b(web[-_ ]?search|duckduckgo?|tavily|exa|serp|brave[-_ ]?search|search[-_ ]?(engine|api))\b/.test(text)) {
    categories.push('search');
  }
  if (/\b(database|sql|postgres|mysql|sqlite|mongo|redis|query|supabase|prisma|d1|turso|neon)\b/.test(text)) {
    categories.push('database');
  }

  if (categories.length === 0) {
    categories.push('custom');
  }
  return categories;
}

export function dedupListings(listings: MarketMCPListing[]): MarketMCPListing[] {
  const seen = new Set<string>();
  return listings.filter((item) => {
    const key = item.name.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function isDisplayable(item: MarketMCPListing | null): item is MarketMCPListing {
  if (!item || typeof item.name !== 'string' || !item.name.trim() || !item.transport?.type) return false;
  return [item.title, item.id, item.description, item.version, item.url, item.command, item.args,
    item.identifier, item.registryType, item.runtimeHint, item.manualConfigNote].every(value => typeof value === 'string')
    && Array.isArray(item.categories) && item.categories.every(value => typeof value === 'string')
    && Array.isArray(item.envVars) && item.envVars.every(field => typeof field?.name === 'string'
      && [field.value, field.default, field.description].every(value => value == null || typeof value === 'string'));
}

export async function fetchOfficialRegistry(cursor?: string, search?: string, signal?: AbortSignal): Promise<{
  listings: MarketMCPListing[];
  pagination: MarketPagination;
}> {
  const params = new URLSearchParams({ limit: '50', version: 'latest' });
  if (cursor) params.set('cursor', cursor);
  const query = search?.trim();
  if (query) params.set('search', query);
  const url = `${OFFICIAL_REGISTRY_URL}?${params.toString()}`;

  const ck = `official_v2_${params.toString()}`;
  const cached = await cacheGet<Awaited<ReturnType<typeof fetchOfficialRegistry>>>(cacheKey(ck));
  signal?.throwIfAborted();
  if (cached?.pagination && Array.isArray(cached.listings) && cached.listings.every(isDisplayable)) return cached;

  const data = await fetchJson<RegistryListResponse>(url, signal);
  if (!Array.isArray(data?.servers)) throw new Error('Invalid MCP registry response');
  const listings = data.servers
    .filter((entry) => {
      const status = entry?._meta?.['io.modelcontextprotocol.registry/official']?.status;
      return status === undefined || status === 'active';
    })
    .map((entry) => {
      try {
        return mapOfficialRegistry(entry);
      } catch {
        return null;
      }
    })
    .filter(isDisplayable);
  const cursorValue = data.metadata?.nextCursor;
  const nextCursor = typeof cursorValue === 'string' ? cursorValue : undefined;
  const result = {
    listings,
    pagination: {
      nextCursor,
      currentPage: 1,
      hasMore: !!nextCursor,
    },
  };

  await cacheSet(cacheKey(ck), result, 30 * 60 * 1000);
  return result;
}

export interface FetchMarketOptions {
  source?: MarketSource;
  cursor?: string;
  pageSize?: number;
  search?: string;
  signal?: AbortSignal;
}

export async function fetchMarketServers(options: FetchMarketOptions = {}): Promise<{
  listings: MarketMCPListing[];
  pagination: MarketPagination;
}> {
  const o = await fetchOfficialRegistry(options.cursor, options.search, options.signal);
  return {
    listings: dedupListings(o.listings),
    pagination: o.pagination,
  };
}

export function searchListings(listings: MarketMCPListing[], query: string): MarketMCPListing[] {
  if (!query.trim()) return listings;
  const q = query.toLowerCase().trim();
  return listings.filter(
    (item) =>
      item.title.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q) ||
      item.name.toLowerCase().includes(q) ||
      item.identifier.toLowerCase().includes(q),
  );
}

export function filterListings(
  listings: MarketMCPListing[],
  filters: { transport?: string; runtime?: string; category?: string },
): MarketMCPListing[] {
  let result = listings;
  if (filters.transport) {
    result = result.filter((item) => item.transport.type === filters.transport);
  }
  if (filters.runtime) {
    result = result.filter((item) => item.runtimeHint === filters.runtime);
  }
  if (filters.category) {
    result = result.filter((item) => item.categories.includes(filters.category as 'search' | 'database' | 'custom'));
  }
  return result;
}

export {
  OFFICIAL_REGISTRY_URL,
  mapOfficialRegistry,
  inferCategories,
};
