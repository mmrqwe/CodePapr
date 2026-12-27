import type { PaprAppListing, PaprMarketRegistry } from '../utils/marketAppTypes';
import { fetchMarketJson } from './marketAppFetch';
import { APP_ID_KEBAB_RE, packageFilePath } from './marketAppPaths';
import { cacheGet, cacheSet } from '../utils/cacheStorage';

export const OFFICIAL_APPS_REGISTRY_URL =
  'https://raw.githubusercontent.com/mmrqwe/codepapr-apps/main/registry.json';
export const OFFICIAL_APPS_RAW_BASE =
  'https://raw.githubusercontent.com/mmrqwe/codepapr-apps/main';

const CACHE_KEY = 'market_apps_registry_v1';
const CACHE_TTL_MS = 10 * 60 * 1_000; // 10 minutes

interface RegistryRequest {
  forceRefresh?: boolean;
  signal?: AbortSignal;
}

export async function fetchMarketAppRegistry(options?: RegistryRequest): Promise<PaprMarketRegistry> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  if (!options?.forceRefresh) {
    const cached = await cacheGet<PaprMarketRegistry>(CACHE_KEY);
    signal?.throwIfAborted();
    if (Array.isArray(cached?.apps)) {
      const result = normalizeRegistry(cached);
      if (result) return result;
    }
  }
  const registry = normalizeRegistry(await fetchMarketJson<PaprMarketRegistry>(OFFICIAL_APPS_REGISTRY_URL, signal));
  if (!registry) throw new Error('Invalid app registry');
  await cacheSet(CACHE_KEY, registry, CACHE_TTL_MS);
  return registry;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function label(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

function dimension(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

// Never spread unknown registry data into a React view. A malformed label can
// fall back to the id. An invalid permission or file declaration must skip the app.
function parseListing(item: unknown): PaprAppListing | null {
  if (!record(item)) return null;
  const id = label(item.id);
  const version = label(item.version);
  const directory = label(item.directory);
  if (!id || !APP_ID_KEBAB_RE.test(id) || !version || !directory || !packageFilePath(directory)) return null;
  const { tags, files, kind, entry, sha256, permissions } = item;
  if (kind !== undefined && kind !== 'app' && kind !== 'plugin') return null;
  if (tags !== undefined && !strings(tags)) return null;
  if (files !== undefined && !strings(files)) return null;
  if (entry !== undefined && (typeof entry !== 'string' || !packageFilePath(entry))) return null;
  if (sha256 !== undefined && (!record(sha256) || !Object.values(sha256).every(
    (value) => typeof value === 'string' && /^[a-f\d]{64}$/i.test(value),
  ))) return null;
  let access: PaprAppListing['permissions'];
  if (permissions !== undefined) {
    if (!record(permissions)) return null;
    const { local, network } = permissions;
    if (local !== undefined && local !== 'none' && local !== 'read' && local !== 'write') return null;
    if (network !== undefined && typeof network !== 'boolean') return null;
    access = { local, network };
  }
  const name = label(item.name) ?? id;
  const surface = record(item.surface) ? item.surface : null;
  return {
    id, version, directory, files, entry, kind: kind ?? 'app',
    name, title: label(item.title) ?? name, titleEn: label(item.titleEn),
    description: label(item.description) ?? '', descriptionEn: label(item.descriptionEn),
    author: label(item.author), icon: label(item.icon),
    tags: [...new Set((tags ?? []).map((tag) => tag.trim()).filter(Boolean))],
    sha256: sha256 as Record<string, string> | undefined,
    permissions: access,
    surface: surface ? {
      type: label(surface.type), position: label(surface.position),
      width: dimension(surface.width), height: dimension(surface.height),
    } : undefined,
  };
}

function normalizeRegistry(registry: PaprMarketRegistry): PaprMarketRegistry | null {
  if (!Array.isArray(registry?.apps)) return null;
  const listings = new Map<string, PaprAppListing>();
  registry.apps.forEach((item, index) => {
    const app = parseListing(item);
    if (!app || listings.has(app.id)) {
      console.warn(`[market] Skipping invalid or duplicate registry entry #${index}`);
      return;
    }
    listings.set(app.id, app);
  });
  if (!listings.size && registry.apps.length) return null;
  return { ...registry, apps: [...listings.values()] };
}

export async function fetchMarketAppListings(options?: RegistryRequest): Promise<PaprAppListing[]> {
  return (await fetchMarketAppRegistry(options)).apps;
}
