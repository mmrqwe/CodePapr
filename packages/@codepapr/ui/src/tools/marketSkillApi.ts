import type { SkillMarketListing } from '../utils/marketSkillTypes';
import { cacheGet, cacheSet, cacheRemove } from '../utils/cacheStorage';
import { isSkillPathSegment } from '../utils/skillsLock';
import { AGENTUSE_REPO, fetchSkillData } from './marketSkillFetch';

const INTROS_PATH = 'awesome-skills/introductions/en';
const LISTING_CONCURRENCY = 8;

interface GitHubFileEntry {
  name: string;
  download_url: string | null;
  type: string;
}

function parseMarkdownIntro(markdown: string, filename: string): SkillMarketListing | null {
  const id = filename.replace(/\.md$/i, '');
  const lines = markdown.split('\n');

  let title = '';
  let description = '';
  let sourceRepo = '';
  let explicitRepo = false;
  let websiteUrl = '';
  const tags: string[] = [];
  const features: string[] = [];
  let verified = false;
  let pending = false;
  let inFeatures = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();

    if (line.startsWith('# ') && i === 0) {
      title = line.slice(2).trim();
      continue;
    }

    if (line.startsWith('**') && line.endsWith('**') && !title && i <= 2) {
      title = line.replace(/\*\*/g, '').trim();
      continue;
    }

    if (/^## Tags\b/i.test(line)) {
      // 只认标签区的状态字段。正文里的示例和介绍不能将 Pending 升级为 Verified。
      let started = false;
      for (let j = i + 1; j < lines.length; j++) {
        const tagLine = lines[j].trim();
        if (tagLine.startsWith('#') || (!tagLine && started)) break;
        if (!tagLine) continue;
        started = true;
        for (const part of tagLine.split('|')) {
          const label = part.replace(/\*/g, '').trim();
          if (/^✅\s*Verified$/i.test(label)) verified = true;
          if (/^(?:🔍\s*)?Pending(?: Verification)?$/i.test(label)) pending = true;
          const cleaned = label.replace(/[^\x20-\x7E\u4e00-\u9fff]+/g, '').trim().toLowerCase();
          if (!cleaned || /^(?:tags?|verified|pending(?: verification)?|verification|:?-+:?)$/.test(cleaned)) continue;
          if (!tags.includes(cleaned)) tags.push(cleaned);
        }
        i = j;
      }
      continue;
    }

    if (!description && line.length > 10 && !line.startsWith('#') && !line.startsWith('**Tags') && !line.startsWith('-') && !line.startsWith('##') && !line.startsWith('|')) {
      if (line.startsWith('**') && line.endsWith('**')) {
        const inner = line.slice(2, -2).trim();
        const colonIdx = inner.indexOf(':');
        if (colonIdx > 0 && inner.slice(0, colonIdx).length < 15) {
          description = inner.slice(colonIdx + 1).trim();
        } else {
          description = inner;
        }
      } else if (description.length < 20 && line.length > 20) {
        description = line;
      }
    }

    if (line.includes('## Key Features') || line.includes('## Key Features & Workflow')) {
      inFeatures = true;
      continue;
    }
    if (inFeatures && line.startsWith('## ') && !line.includes('Key Feature')) {
      inFeatures = false;
      continue;
    }
    if (inFeatures && line.match(/^\d+\.\s+/)) {
      features.push(line.replace(/^\d+\.\s+/, '').trim());
    }

    // 仓库字段优先于正文中的依赖、示例链接。不要用后面的任意 URL 替换安装来源。
    const sourceField = /^(?:[-*]\s*)*\[?(?:source|repository|github)(?: repository)?\s*[:*\]]/i.test(line);
    if (!explicitRepo && (!sourceRepo || sourceField)) {
      const match = line.match(/https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i);
      if (match && (sourceField || match[1].toLowerCase() !== AGENTUSE_REPO)) {
        sourceRepo = `https://github.com/${match[1]}`;
        explicitRepo = sourceField;
      }
    }

    if (line.includes('website') || line.includes('Website') || line.includes('Official')) {
      const match = line.match(/\(https?:\/\/(?!github\.com)[^)]+\)/);
      if (match) {
        websiteUrl = match[0].slice(1, -1);
      }
    }
  }

  if (!title) title = id.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

  const isPlugin =
    markdown.toLowerCase().includes('claude code plugin') ||
    markdown.toLowerCase().includes('plugin install') ||
    markdown.toLowerCase().includes('must be installed through the official plugin system');

  return {
    id,
    name: id,
    title,
    description: description || `${title} - AI agent skill available on AgentUse Market.`,
    tags,
    verified: verified && !pending,
    sourceRepo: sourceRepo || `https://github.com/${AGENTUSE_REPO}`,
    websiteUrl,
    features,
    isPlugin,
  };
}

const LISTINGS_CACHE_KEY = 'codepapr.skillmarket.listings.v2';
interface Catalog {
  listings: SkillMarketListing[];
  unavailable: number;
}
let inFlight: Promise<Catalog> | undefined;

function validListing(item: SkillMarketListing): boolean {
  return !!item && typeof item.id === 'string' && isSkillPathSegment(item.id) &&
    item.name === item.id && typeof item.title === 'string' && typeof item.description === 'string' &&
    typeof item.verified === 'boolean' && typeof item.isPlugin === 'boolean' &&
    Array.isArray(item.tags) && item.tags.every(tag => typeof tag === 'string') &&
    Array.isArray(item.features) && item.features.every(feature => typeof feature === 'string') &&
    typeof item.sourceRepo === 'string' && /^https:\/\/github\.com\//.test(item.sourceRepo) &&
    typeof item.websiteUrl === 'string' && (!item.websiteUrl || /^https?:\/\//.test(item.websiteUrl));
}

export async function fetchSkillListings(options?: {
  forceRefresh?: boolean;
  onPartial?: (count: number) => void;
}): Promise<SkillMarketListing[]> {
  inFlight ??= loadCatalog(options?.forceRefresh).finally(() => { inFlight = undefined; });
  const { listings, unavailable } = await inFlight;
  if (unavailable) options?.onPartial?.(unavailable);
  return listings;
}

async function loadCatalog(forceRefresh = false): Promise<Catalog> {
  if (forceRefresh) {
    await cacheRemove(LISTINGS_CACHE_KEY);
  } else {
    const cached = await cacheGet<SkillMarketListing[]>(LISTINGS_CACHE_KEY);
    if (Array.isArray(cached) && cached.length && cached.every(validListing)) return { listings: cached, unavailable: 0 };
  }

  const apiUrl = `https://api.github.com/repos/${AGENTUSE_REPO}/contents/${INTROS_PATH}`;
  const entries = await fetchSkillData<GitHubFileEntry[]>(apiUrl, 'json');
  const files = entries.filter(entry => entry.type === 'file' && /\.md$/i.test(entry.name));
  const queue = files.values();
  const listings: SkillMarketListing[] = [];
  let failure: unknown;
  const worker = async () => {
    for (const entry of queue) {
      try {
        if (!entry.download_url || !isSkillPathSegment(entry.name)) throw new Error(entry.name);
        const content = await fetchSkillData<string>(entry.download_url, 'text');
        const listing = parseMarkdownIntro(content, entry.name);
        if (!listing || !validListing(listing)) throw new Error(entry.name);
        listings.push(listing);
      } catch (error) {
        failure ??= error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(files.length, LISTING_CONCURRENCY) }, worker));
  if (!listings.length && failure) throw failure;
  listings.sort((a, b) => Number(b.verified) - Number(a.verified) || a.title.localeCompare(b.title));
  if (listings.length && !failure) await cacheSet(LISTINGS_CACHE_KEY, listings, 5 * 60 * 1000);
  return { listings, unavailable: files.length - listings.length };
}

export function listSkillTags(listings: SkillMarketListing[]): string[] {
  const seen = new Map<string, string>();
  for (const listing of listings) {
    for (const tag of listing.tags) {
      const trimmed = tag.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (!seen.has(key)) {
        seen.set(key, trimmed);
      }
    }
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

export function searchSkills(
  listings: SkillMarketListing[],
  query: string,
  tag?: string | null,
): SkillMarketListing[] {
  const q = query.toLowerCase().trim();
  const tagNeedle = tag?.trim().toLowerCase() ?? '';
  return listings.filter((item) => {
    if (tagNeedle && !item.tags.some((t) => t.trim().toLowerCase() === tagNeedle)) {
      return false;
    }
    if (!q) return true;
    return (
      item.title.toLowerCase().includes(q) ||
      item.name.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q) ||
      item.tags.some((t) => t.toLowerCase().includes(q))
    );
  });
}
