import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isBinarySkillResource,
  collectSkillPackResources,
  planSkillInstall,
  packDirCandidates,
  previewSkillMarkdown,
  rawGithubUrl,
  resourceDirCandidates,
} from './marketSkillInstall';

describe('market skill downloads', () => {
  afterEach(() => vi.unstubAllGlobals());
  const missing = () => new Response(null, { status: 404 });

  it('only reads resources from the matching pack and never a sibling or repo-wide fallback', async () => {
    const request = vi.fn(async () => missing());
    vi.stubGlobal('fetch', request);
    await expect(collectSkillPackResources({
      repoPath: 'acme/suite', branch: 'main', packDir: 'skills/search', skillId: 'search',
    })).resolves.toEqual([]);
    expect(request).toHaveBeenCalledTimes(5);
  });

  it('previews and installs the same external source even with a catalog-like repository name', async () => {
    const repo = 'https://github.com/acme/agent-use-skills-extra';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('zerone-agent/') && url.endsWith('/SKILL.md')) return new Response('fallback');
      if (url.endsWith('/repos/acme/agent-use-skills-extra')) return Response.json({ default_branch: 'dev' });
      if (url.endsWith('/dev/skills/search/SKILL.md')) return new Response('source');
      if (url.endsWith('/contents/skills/search/templates?ref=dev')) return Response.json([{ type: 'file', name: 'hello.txt' }]);
      if (url.endsWith('/dev/skills/search/templates/hello.txt')) return new Response('template');
      return missing();
    }));
    expect(await previewSkillMarkdown('search', repo)).toBe('source');
    const result = await planSkillInstall('search', repo);
    expect(result.plan?.skillFiles[0].content).toBe('source');
    expect(result.plan?.extraFiles[0]).toEqual({ relativePath: '.CodePapr/skills/search/templates/hello.txt', content: 'template' });
  });

  it('keeps valid sub-skills on the selected branch and skips ordinary folders with no SKILL.md', async () => {
    const repo = 'https://github.com/acme/collection';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/repos/acme/collection')) return Response.json({ default_branch: 'dev' });
      if (url.endsWith('/contents/skills?ref=dev')) return Response.json([
        { name: 'guide', type: 'dir' }, { name: 'images', type: 'dir' }, { name: 'write', type: 'dir' },
      ]);
      if (url.endsWith('/dev/skills/guide/SKILL.md')) return new Response('guide');
      if (url.endsWith('/dev/skills/write/SKILL.md')) return new Response('write');
      return missing();
    }));
    const result = await planSkillInstall('collection', repo);
    expect(result.plan?.skillFiles.map(file => file.skillId)).toEqual(['guide', 'write']);
    expect(result.plan?.extraFiles).toEqual([]);
  });

  it('does not silently drop one installed child on transient failures', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/repos/acme/suite')) return Response.json({ default_branch: 'main' });
      if (url.endsWith('/contents/skills?ref=main')) return Response.json([
        { name: 'one', type: 'dir' }, { name: 'two', type: 'dir' },
      ]);
      if (url.endsWith('/skills/one/SKILL.md')) return new Response('first');
      if (url.endsWith('/skills/two/SKILL.md')) return new Response('', { status: 503 });
      return missing();
    }));
    const result = await planSkillInstall('suite', 'https://github.com/acme/suite');
    expect(result.ok).toBe(false);
    expect(result.error).toContain('503');
  });

  it('retains empty text assets, skips binary resources, and rejects unsafe entry names', async () => {
    let invalid = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/contents/skills/search/templates?ref=main')) return Response.json([
        { type: 'file', name: 'blank.txt' }, { type: 'file', name: 'icon.png' },
        ...(invalid ? [{ type: 'file', name: '..\\..\\unrelated.md' }] : []),
      ]);
      if (url.endsWith('blank.txt')) return new Response('');
      return missing();
    }));
    const options = { repoPath: 'acme/suite', branch: 'main', packDir: 'skills/search', skillId: 'search' };
    await expect(collectSkillPackResources(options)).resolves.toEqual([
      { relativePath: '.CodePapr/skills/search/templates/blank.txt', content: '' },
    ]);
    invalid = true;
    await expect(collectSkillPackResources(options)).rejects.toThrow(/unrelated/);
  });
});

describe('marketSkillInstall paths', () => {
  it('builds pack dir candidates that include skills/ and .CodePapr/skills/', () => {
    const dirs = packDirCandidates('article-illustrator');
    expect(dirs).toContain('skills/article-illustrator');
    expect(dirs).toContain('.CodePapr/skills/article-illustrator');
    expect(dirs).toContain('.claude/skills/article-illustrator');
    expect(dirs).toContain('article-illustrator');
  });

  it('looks up resources under the same pack dir as SKILL.md', () => {
    expect(resourceDirCandidates('skills/search')).toEqual([
      'skills/search/agents',
      'skills/search/references',
      'skills/search/templates',
      'skills/search/scripts',
      'skills/search/commands',
    ]);
  });

  it('skips binary pack resources that write_text_file cannot store', () => {
    expect(isBinarySkillResource('icon.png')).toBe(true);
    expect(isBinarySkillResource('render.py')).toBe(false);
    expect(isBinarySkillResource('schema.json')).toBe(false);
  });

  it('points raw URLs at the resolved branch instead of always main', () => {
    expect(rawGithubUrl('acme/skills', 'develop', 'skills/foo/SKILL.md')).toBe(
      'https://raw.githubusercontent.com/acme/skills/develop/skills/foo/SKILL.md'
    );
  });
});

describe('previewSkillMarkdown', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns a truncated SKILL.md preview from the catalog', async () => {
    const body = `# Search\n\n${'x'.repeat(9_000)}`;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => ({
        ok: String(url).includes('awesome-skills/skills/search/SKILL.md'),
        text: async () => body,
      }))
    );

    const preview = await previewSkillMarkdown('search', '');
    expect(preview?.startsWith('# Search')).toBe(true);
    expect(preview?.endsWith('…')).toBe(true);
    expect(preview?.length).toBeLessThan(body.length);
  });
});
