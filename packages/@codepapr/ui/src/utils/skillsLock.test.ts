import { describe, expect, it, vi } from 'vitest';
import { sha256 } from '@codepapr/common';
import { queueSkillOperation, waitForSkillOperations } from './projectConfigFiles';
import {
  buildLockEntry,
  collectDefinitionIds,
  collectOverwriteCandidates,
  collectUninstallSkillIds,
  emptySkillsLock,
  isSkillListingInstalled,
  readExistingSkillFiles,
  loadSkillsLock,
  parseSkillsLock,
  pruneSkillFromLock,
  removeListingFromLock,
  serializeSkillsLock,
  skillMarkdownPath,
  upsertLockEntry,
} from './skillsLock';

const PLUGIN_LISTING = { id: 'design-suite', name: 'design-suite' };
const SIMPLE_LISTING = { id: 'search', name: 'search' };

function pluginLock() {
  return {
    version: 1 as const,
    skills: {
      'design-suite': {
        listingId: 'design-suite',
        listingName: 'design-suite',
        source: 'acme/design-skills',
        sourceType: 'github' as const,
        sourceRepo: 'https://github.com/acme/design-skills',
        skillIds: ['illustrator', 'palette'],
        files: {
          [skillMarkdownPath('illustrator')]: 'aaa',
          [skillMarkdownPath('palette')]: 'bbb',
        },
        installedAt: 1,
      },
    },
  };
}

describe('skillsLock', () => {
  it('serializes aliases of the same Windows workspace and releases the queue after failure', async () => {
    const order: string[] = [];
    let finish!: () => void;
    const first = queueSkillOperation('D:\\Work\\One\\', async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      order.push('first');
      throw new Error('failed');
    });
    const next = queueSkillOperation('d:/work/one', async () => { order.push('next'); });
    const loaded = waitForSkillOperations('D:/Work/One').then(() => order.push('read'));
    await queueSkillOperation('d:/work/two', async () => { order.push('other'); });
    finish();
    await expect(first).rejects.toThrow('failed');
    await Promise.all([next, loaded]);
    expect(order).toEqual(['other', 'first', 'next', 'read']);
  });

  it('prunes the selected source while retaining nested sub-skills from the same pack', () => {
    const entry = buildLockEntry({
      listingId: 'pack', listingName: 'pack', sourceRepo: 'https://github.com/a/b',
      skillFiles: ['parent', 'parent/child'].map(skillId =>
        ({ skillId, relativePath: skillMarkdownPath(skillId), content: 'c' })),
    });
    const next = pruneSkillFromLock({ version: 1, skills: { pack: entry } }, 'parent');
    expect(next.skills.pack.skillIds).toEqual(['parent/child']);
    expect(Object.keys(next.skills.pack.files)).toEqual([skillMarkdownPath('parent/child')]);
  });

  it('only treats a confirmed missing lock or overwrite candidate as new', async () => {
    const read = vi.fn().mockRejectedValue('路径不存在或无法访问: Access denied (os error 5)');
    await expect(loadSkillsLock(read, '/a')).rejects.toMatch(/Access denied/);
    await expect(readExistingSkillFiles(read, '/a', [skillMarkdownPath('search')])).rejects.toMatch(/Access denied/);
    read.mockRejectedValue('路径不存在或无法访问: 系统找不到指定的路径。 (os error 3)');
    expect(await loadSkillsLock(read, '/a')).toEqual(emptySkillsLock());
    expect(await readExistingSkillFiles(read, '/a', [skillMarkdownPath('search')])).toEqual(new Map());
  });

  it.each([
    { content: '{' },
    { content: JSON.stringify({ version: 2, skills: {} }) },
    { content: JSON.stringify({ skills: { broken: { skillIds: [] } } }) },
    { content: JSON.stringify({ skills: { broken: { skillIds: ['../agents'] } } }) },
    { content: JSON.stringify({ skills: { broken: { skillIds: ['search'], files: { '../a': 'h' } } } }) },
    { content: serializeSkillsLock(pluginLock()), truncatedByBytes: true },
    { content: serializeSkillsLock(pluginLock()), truncatedByRange: true },
  ])('prevents rewriting unreadable installation records %#', async result => {
    await expect(loadSkillsLock(vi.fn().mockResolvedValue(result), '/a')).rejects.toThrow('skills-lock.json');
  });

  it('leaves other listings and unrelated files alone on uninstall', () => {
    const lock = pluginLock();
    expect(collectUninstallSkillIds(SIMPLE_LISTING, lock, new Set())).toEqual([]);
    const child = { id: 'palette', name: 'palette' };
    expect(isSkillListingInstalled(child, lock, new Set(['palette']))).toBe(false);
    expect(removeListingFromLock(lock, child)).toEqual(lock);
    expect(isSkillListingInstalled({ id: 'constructor', name: 'constructor' }, lock, new Set())).toBe(false);
    expect(collectDefinitionIds([{ id: 'search', sourcePath: '/global/skills/search/SKILL.md' }])).toEqual(new Set());
  });
  it('parses lock entries and ignores malformed cards', () => {
    const lock = parseSkillsLock(
      JSON.stringify({
        version: 1,
        skills: {
          search: {
            listingId: 'search',
            listingName: 'search',
            source: 'zerone-agent/agent-use-skills',
            sourceType: 'github',
            sourceRepo: 'https://github.com/zerone-agent/agent-use-skills',
            skillIds: ['search'],
            files: { [skillMarkdownPath('search')]: 'abc' },
            installedAt: 9,
          },
          broken: { listingId: 'broken' },
        },
      })
    );

    expect(Object.keys(lock.skills)).toEqual(['search']);
    expect(lock.skills.search?.skillIds).toEqual(['search']);
  });

  it('round-trips serialize/parse', () => {
    const entry = buildLockEntry({
      listingId: 'design-suite',
      listingName: 'design-suite',
      sourceRepo: 'https://github.com/acme/design-skills',
      skillFiles: [
        { skillId: 'illustrator', relativePath: skillMarkdownPath('illustrator'), content: '# a' },
      ],
      installedAt: 42,
    });
    const parsed = parseSkillsLock(serializeSkillsLock(upsertLockEntry(emptySkillsLock(), entry)));
    expect(parsed.skills['design-suite']?.files[skillMarkdownPath('illustrator')]).toBe(sha256('# a'));
    expect(parsed.skills['design-suite']?.source).toBe('acme/design-skills');
    expect(parsed.skills['design-suite']?.installedAt).toBe(42);
  });

  it('treats a plugin listing as installed via lock sub-skill ids, not the card id', () => {
    const definitionIds = collectDefinitionIds([
      { id: 'illustrator', name: 'illustrator' },
      { id: 'palette', name: 'palette' },
    ]);

    expect(isSkillListingInstalled(PLUGIN_LISTING, pluginLock(), definitionIds)).toBe(true);
    expect(isSkillListingInstalled(PLUGIN_LISTING, pluginLock(), new Set())).toBe(false);
    expect(isSkillListingInstalled(PLUGIN_LISTING, emptySkillsLock(), definitionIds)).toBe(false);
  });

  it('falls back to listing name when there is no lock (legacy single-pack install)', () => {
    expect(
      isSkillListingInstalled(SIMPLE_LISTING, emptySkillsLock(), collectDefinitionIds([{ id: 'search' }]))
    ).toBe(true);
    expect(
      isSkillListingInstalled(SIMPLE_LISTING, emptySkillsLock(), collectDefinitionIds([{ id: 'other' }]))
    ).toBe(false);
  });

  it('ignores frontmatter name so user-renamed skills never masquerade as market installs', () => {
    const definitionIds = collectDefinitionIds([{ id: 'my-notes', name: 'search' }]);
    expect(definitionIds.has('search')).toBe(false);
    expect(isSkillListingInstalled(SIMPLE_LISTING, emptySkillsLock(), definitionIds)).toBe(false);
  });

  it('stops showing installed after every locked sub-skill is gone', () => {
    const afterDelete = pruneSkillFromLock(
      pruneSkillFromLock(pluginLock(), 'illustrator'),
      'palette'
    );
    expect(afterDelete.skills).toEqual({});
    expect(
      isSkillListingInstalled(
        PLUGIN_LISTING,
        afterDelete,
        collectDefinitionIds([])
      )
    ).toBe(false);
  });

  it('keeps the parent listing installed while any locked sub-skill remains', () => {
    const afterOneDelete = pruneSkillFromLock(pluginLock(), 'illustrator');
    expect(afterOneDelete.skills['design-suite']?.skillIds).toEqual(['palette']);
    expect(
      isSkillListingInstalled(
        PLUGIN_LISTING,
        afterOneDelete,
        collectDefinitionIds([{ id: 'palette' }])
      )
    ).toBe(true);
  });

  it('overwrite candidates include planned sub-skill paths, not only listing.name', () => {
    const paths = collectOverwriteCandidates(PLUGIN_LISTING, emptySkillsLock(), ['illustrator', 'palette']);
    expect(paths).toContain(skillMarkdownPath('design-suite'));
    expect(paths).toContain(skillMarkdownPath('illustrator'));
    expect(paths).toContain(skillMarkdownPath('palette'));
  });

  it('overwrite candidates include previously locked files', () => {
    const paths = collectOverwriteCandidates(PLUGIN_LISTING, pluginLock(), []);
    expect(paths).toContain(skillMarkdownPath('illustrator'));
    expect(paths).toContain(skillMarkdownPath('palette'));
  });

  it('uninstall targets plugin sub-skills from the lock, not the card id', () => {
    expect(
      collectUninstallSkillIds(
        PLUGIN_LISTING,
        pluginLock(),
        collectDefinitionIds([{ id: 'illustrator' }, { id: 'palette' }])
      )
    ).toEqual(['illustrator', 'palette']);
  });

  it('uninstall falls back to listing name for a legacy single-pack install', () => {
    expect(
      collectUninstallSkillIds(
        SIMPLE_LISTING,
        emptySkillsLock(),
        collectDefinitionIds([{ id: 'search' }])
      )
    ).toEqual(['search']);
  });

  it('removeListingFromLock drops the whole plugin entry', () => {
    expect(removeListingFromLock(pluginLock(), PLUGIN_LISTING).skills).toEqual({});
  });

  it('rebuilds installed identity from current definitions instead of accumulating stale ids', () => {
    const staleIfMerged = new Set(['deleted-skill', 'search']);
    const definitionIds = collectDefinitionIds([{ id: 'search' }]);
    const installed = [...staleIfMerged].filter(
      (id) =>
        isSkillListingInstalled({ id, name: id }, emptySkillsLock(), definitionIds) ||
        definitionIds.has(id)
    );
    expect(installed).toEqual(['search']);
    expect(installed).not.toContain('deleted-skill');
  });
});
