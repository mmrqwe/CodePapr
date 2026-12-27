import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SkillMarketListing } from '../utils/marketSkillTypes';
import { cacheGet, cacheSet } from '../utils/cacheStorage';
import { fetchSkillListings, listSkillTags, searchSkills } from './marketSkillApi';

vi.mock('../utils/cacheStorage', () => ({ cacheGet: vi.fn(), cacheSet: vi.fn(), cacheRemove: vi.fn() }));

describe('fetchSkillListings', () => {
  const files = (count: number) => Array.from({ length: count }, (_, i) => ({
    name: `tool-${i}.md`, type: 'file', download_url: `https://raw.githubusercontent.com/zerone-agent/agent-use-skills/main/tool-${i}.md`,
  }));
  afterEach(() => {
    vi.resetAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('treats only catalog metadata as verification and preserves ordinary tags', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json(files(2)))
      .mockResolvedValueOnce(new Response('# A\n\n## Tags\nStage | 🔍 Pending Verification\n\n## Key Features\n1. ✅ Verified'))
      .mockResolvedValueOnce(new Response('# B\n\n## Tags\n| **Design** | ✅ Verified |')));
    const list = await fetchSkillListings();
    expect(list.map(item => [item.title, item.verified, item.tags])).toEqual([
      ['B', true, ['design']], ['A', false, ['stage']],
    ]);
  });

  it('does not replace the declared repository with an unrelated link in a later example', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(files(1)))
      .mockResolvedValueOnce(new Response('# A\n\nSource: https://github.com/acme/main\n\n## Usage\nSee https://github.com/acme/example')));
    expect((await fetchSkillListings())[0]?.sourceRepo).toBe('https://github.com/acme/main');
  });

  it('preserves an explicit catalog repository even with other linked examples', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(files(1)))
      .mockResolvedValueOnce(new Response('# A\n\nSee https://github.com/acme/example\n\n**Source**: https://github.com/zerone-agent/agent-use-skills\n\n## Usage\nSee https://github.com/acme/sample')));
    expect((await fetchSkillListings())[0]?.sourceRepo).toBe('https://github.com/zerone-agent/agent-use-skills');
  });

  it('retries corrupt caches, does not cache partial catalogs, and surfaces complete failures', async () => {
    vi.mocked(cacheGet).mockResolvedValueOnce([{ id: 'broken', tags: null }]);
    const failing = () => new Response('', { status: 503 });
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json(files(2)))
      .mockResolvedValueOnce(failing())
      .mockResolvedValueOnce(new Response('# Available'))
      .mockResolvedValueOnce(Response.json(files(1)))
      .mockResolvedValueOnce(failing()));
    const onPartial = vi.fn();
    expect((await fetchSkillListings({ onPartial })).map(item => item.title)).toEqual(['Available']);
    expect(onPartial).toHaveBeenCalledWith(1);
    await expect(fetchSkillListings()).rejects.toThrow('503');
    expect(cacheSet).not.toHaveBeenCalled();
  });

  it('shares simultaneous catalog requests and bounds parallel downloads', async () => {
    let running = 0;
    let peak = 0;
    const request = vi.fn(async (url: string) => {
      if (url.includes('api.github.com')) return Response.json(files(18));
      peak = Math.max(peak, ++running);
      await Promise.resolve();
      running--;
      return new Response('# A');
    });
    vi.stubGlobal('fetch', request);
    const [first, second] = await Promise.all([fetchSkillListings(), fetchSkillListings()]);
    expect(first).toHaveLength(18);
    expect(second).toEqual(first);
    expect(request).toHaveBeenCalledTimes(19);
    expect(peak).toBeLessThanOrEqual(8);
    expect(cacheSet).toHaveBeenCalledTimes(1);
  });

  it('keeps the timeout active while a listing body is still loading', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    let finish!: (value: string) => void;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(files(1)))
      .mockImplementationOnce(async (_url, init) => ({
        ok: true, text: () => new Promise<string>(resolve => {
          signal = init.signal;
          finish = resolve;
        }),
      })));
    const pending = fetchSkillListings();
    await vi.advanceTimersByTimeAsync(60_001);
    finish('# A');
    await pending;
    expect(signal?.aborted).toBe(true);
  });
});

function listing(overrides: Partial<SkillMarketListing>): SkillMarketListing {
  return {
    id: 'search',
    name: 'search',
    title: 'Search',
    description: 'Look things up',
    tags: ['productivity'],
    verified: true,
    sourceRepo: 'https://github.com/acme/search',
    websiteUrl: '',
    features: [],
    isPlugin: false,
    ...overrides,
  };
}

describe('searchSkills', () => {
  const listings = [
    listing({ id: 'search', title: 'Search', tags: ['productivity'] }),
    listing({
      id: 'illustrator',
      name: 'illustrator',
      title: 'Article Illustrator',
      description: 'Draw cover art',
      tags: ['design', 'documents'],
    }),
  ];

  it('filters by a tag that is actually present on listings', () => {
    expect(searchSkills(listings, '', 'design').map((item) => item.id)).toEqual(['illustrator']);
  });

  it('combines text query with tag filter', () => {
    expect(searchSkills(listings, 'article', 'design')).toHaveLength(1);
    expect(searchSkills(listings, 'article', 'productivity')).toHaveLength(0);
  });

  it('matches the installation name and the same trimmed tags offered in the catalog', () => {
    const item = listing({ id: 'report-v2', name: 'report-v2', title: 'Reports', tags: [' Business '] });
    const [tag] = listSkillTags([item]);
    expect(searchSkills([item], 'REPORT-v2', tag)).toEqual([item]);
  });

  it('lists unique tags from the catalog, not a fixed enum', () => {
    expect(listSkillTags(listings)).toEqual(['design', 'documents', 'productivity']);
  });
});
