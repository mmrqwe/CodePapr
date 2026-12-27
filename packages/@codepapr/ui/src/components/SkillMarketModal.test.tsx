// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SkillDefinition } from '@codepapr/core';
import type { SkillInstallPlan } from '../tools/marketSkillInstall';
import { ensureDefaultSearchSkill } from '../utils/projectConfigLoader';
import { buildLockEntry, serializeSkillsLock, SKILLS_LOCK_PATH, skillMarkdownPath } from '../utils/skillsLock';

const mock = vi.hoisted(() => ({
  invoke: vi.fn(),
  plan: vi.fn(),
  list: vi.fn(),
  preview: vi.fn(),
  reload: vi.fn(),
  setEnabled: vi.fn(),
  revision: 0,
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mock.invoke }));
vi.mock('../store/agentStore', async () => {
  const { create } = await import('zustand');
  return {
    useAgentStore: create(() => ({
      settings: { lang: 'en' },
      workspacePath: '/a',
      _skillDefinitions: [],
      _loadProjectConfig: mock.reload,
      setSkillEnabledState: mock.setEnabled,
      noteWorkspaceMutation: vi.fn(),
    })),
    getWorkspaceSelectionRevision: () => mock.revision,
  };
});
vi.mock('../tools/marketSkillApi', async importOriginal => ({
  ...await importOriginal<typeof import('../tools/marketSkillApi')>(),
  fetchSkillListings: mock.list,
}));
vi.mock('../tools/marketSkillInstall', async importOriginal => ({
  ...await importOriginal<typeof import('../tools/marketSkillInstall')>(),
  planSkillInstall: mock.plan,
  previewSkillMarkdown: mock.preview,
}));

import { SkillMarketModal } from './SkillMarketModal';
import { useAgentStore } from '../store/agentStore';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

const listing = {
  id: 'suite', name: 'suite', title: 'Suite', description: 'Test skill', tags: [],
  verified: false, sourceRepo: 'https://github.com/example/suite', websiteUrl: '', features: [],
  isPlugin: false,
};
const markdown = skillMarkdownPath('search');
const skillFile = { skillId: 'search', relativePath: markdown, content: 'v2' };
const plan: SkillInstallPlan = { skillFiles: [skillFile], extraFiles: [] };
const record = buildLockEntry({
  listingId: listing.id, listingName: listing.name, sourceRepo: listing.sourceRepo, skillFiles: [skillFile],
});
const originalLock = serializeSkillsLock({ version: 1, skills: { suite: record } });
const skill = { id: 'search', sourcePath: markdown } as SkillDefinition;

describe('SkillMarketModal', () => {
  let container: HTMLDivElement;
  let root: Root;
  let files: Map<string, string>;

  const button = (name: string) => {
    const target = [...container.querySelectorAll('button')].find(item => item.textContent === name);
    if (!target) throw new Error(`Missing ${name} in ${container.textContent}`);
    return target;
  };
  const click = (name: string) => act(async () => { button(name).click(); });
  const open = async (definitions: SkillDefinition[] = []) => {
    useAgentStore.setState({ workspacePath: '/a', _skillDefinitions: definitions });
    await act(async () => { root.render(<SkillMarketModal onClose={vi.fn()} />); });
  };
  const switchWorkspace = (workspacePath: string) => act(async () => {
    mock.revision++;
    useAgentStore.setState({ workspacePath, _skillDefinitions: [] });
  });
  const changes = () => mock.invoke.mock.calls.filter(([cmd]) => /^(write|delete)/.test(cmd));

  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    mock.list.mockResolvedValue([listing]);
    mock.preview.mockResolvedValue('preview');
    mock.plan.mockResolvedValue({ ok: true, plan });
    files = new Map();
    mock.invoke.mockImplementation(async (cmd, { relativePath, content, expectedOriginal }) => {
      if (cmd === 'read_text_file') {
        if (!files.has(relativePath)) throw new Error('No such file (os error 2)');
        return { content: files.get(relativePath) };
      }
      if (expectedOriginal && (files.get(relativePath) ?? null) !== expectedOriginal.content) {
        throw new Error('FILE_WRITE_CONFLICT: 文件已改变，请重新读取后再保存');
      }
      if (cmd === 'write_text_file') files.set(relativePath, content);
      if (cmd === 'delete_workspace_dir') return files.delete(relativePath + '/SKILL.md');
      if (cmd === 'delete_workspace_file') return files.delete(relativePath);
      return true;
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    vi.restoreAllMocks();
  });

  it('requests the catalog, project lock and selected preview once under Strict Mode', async () => {
    useAgentStore.setState({ workspacePath: '/a', _skillDefinitions: [] });
    await act(async () => root.render(<StrictMode><SkillMarketModal onClose={vi.fn()} /></StrictMode>));
    await click('Suite');
    expect(container.querySelector('pre')?.textContent).toBe('preview');
    expect({
      catalog: mock.list.mock.calls.length,
      lock: mock.invoke.mock.calls.filter(([, args]) => args.relativePath === SKILLS_LOCK_PATH).length,
      preview: mock.preview.mock.calls.length,
    }).toEqual({ catalog: 1, lock: 1, preview: 1 });
  });

  it('returns focus through the detail, catalog and opener without handling IME Escape', async () => {
    const close = vi.fn();
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    useAgentStore.setState({ workspacePath: '/a', _skillDefinitions: [] });
    mock.list.mockResolvedValue([{ ...listing, tags: ['art'] }]);
    const esc = (isComposing = false) => act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing, bubbles: true }));
    });
    try {
      await act(async () => root.render(<SkillMarketModal onClose={close} />));
      expect(container.querySelector('[role="dialog"]')).toBeTruthy();
      expect(button('All').getAttribute('aria-pressed')).toBe('true');
      await click('Suite');
      expect(document.activeElement).toBe(button('Back to results'));
      await esc(true);
      expect(container.querySelector('pre')).toBeTruthy();
      await esc();
      expect(document.activeElement).toBe(button('Suite'));
      expect(close).not.toHaveBeenCalled();
      await esc();
      expect(close).toHaveBeenCalledOnce();
      await act(async () => root.render(null));
      expect(document.activeElement).toBe(opener);
    } finally {
      opener.remove();
    }
  });

  it('prevents stale downloads from writing when switching away and back', async () => {
    let finish!: () => void;
    mock.plan.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ ok: true, plan });
    }));
    await open();
    await click('Install');
    await switchWorkspace('/b');
    await switchWorkspace('/a');
    await act(async () => { finish(); });
    expect(changes()).toEqual([]);
    expect(mock.reload).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('Skill installed');
  });

  it('keeps available listings visible when only some downloads failed', async () => {
    mock.list.mockImplementationOnce(async ({ onPartial }) => {
      onPartial?.(2);
      return [listing];
    });
    await open();
    expect(container.querySelector('[role=status]')?.textContent).toContain('2 skills');
    expect(button('Suite')).toBeTruthy();
    await switchWorkspace('/b');
    expect(container.querySelector('[role=status]')).toBeNull();
  });

  it.each(['catalog', 'details'])('keeps keyboard focus during an install and error retry in %s', async view => {
    let finish!: () => void;
    mock.plan.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ ok: false, error: 'Cannot download this template' });
    }));
    await open();
    if (view === 'details') await click('Suite');
    const last = (label: string) => [...container.querySelectorAll('button')].filter(b => b.textContent === label).at(-1)!;
    const install = last('Install');
    install.focus();
    await act(async () => install.click());
    expect(document.activeElement).toBe(install);
    expect(install.getAttribute('aria-disabled')).toBe('true');
    await act(async () => install.click());
    expect(mock.plan).toHaveBeenCalledOnce();
    await act(async () => finish());
    expect(document.activeElement).toBe(last('Retry'));
    expect(changes()).toEqual([]);
    if (view === 'details') {
      await act(async () => {
        document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(document.activeElement).toBe(button('Suite'));
    }
  });

  it('moves focus to the same card after uninstall removes the focused action', async () => {
    files.set(SKILLS_LOCK_PATH, originalLock);
    files.set(markdown, 'old');
    mock.reload.mockImplementationOnce(async () => useAgentStore.setState({ _skillDefinitions: [] }));
    await open([skill]);
    button('Uninstall').focus();
    await click('Uninstall');
    expect(document.activeElement).toBe(button('Install'));
  });

  it('keeps details on the selected listing and hides actions excluded by the filter', async () => {
    const other = {
      ...listing, title: 'Writing', id: 'write', name: 'write', isPlugin: true, tags: ['docs'],
      websiteUrl: 'https://example.test', features: ['Export'],
    };
    mock.list.mockResolvedValue([{ ...listing, tags: ['art'] }, other]);
    let finish!: () => void;
    mock.preview.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve('old'); }));
    await open();
    await click('Suite');
    await click('Writing');
    await act(async () => { finish(); });
    expect(container.querySelector('pre')?.textContent).toBe('preview');
    expect(container.textContent).toContain('Export');
    expect(container.querySelector('a[href="https://example.test"]')).not.toBeNull();
    await click('art');
    expect(container.textContent).not.toContain('Writing');
    expect(container.querySelector('pre')).toBeNull();
    await click('All');
    await click('Writing');
    const input = container.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'missing');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).toContain('No skills found');
    expect(container.querySelector('pre')).toBeNull();
    expect(changes()).toEqual([]);
  });

  it('shows failed preview and install errors in the details, then retries the same plan once', async () => {
    mock.preview.mockRejectedValueOnce(new Error('offline'));
    mock.plan.mockResolvedValueOnce({ ok: false, error: 'HTTP 503' });
    await open();
    await click('Suite');
    expect(container.textContent).toContain('Failed to load preview');
    await act(async () => {
      const detailInstall = [...container.querySelectorAll('button')].filter(item => item.textContent === 'Install').at(-1)!;
      detailInstall.click();
    });
    expect(container.textContent).toContain('HTTP 503');
    expect(changes()).toEqual([]);
    await click('Back to results');
    await click('Retry');
    expect(mock.plan).toHaveBeenCalledTimes(2);
    expect(files.get(markdown)).toBe('v2');
    expect(container.textContent).not.toContain('HTTP 503');
  });

  it('does not shadow a user-owned flat skill when a new plugin has an identically named child', async () => {
    const flat = '.CodePapr/skills/search.md';
    files.set(flat, 'my notes');
    await open([{ id: 'search', sourcePath: flat } as SkillDefinition]);
    await click('Install');
    expect(changes()).toEqual([]);
    expect(container.textContent).toContain('search');
    expect(files.get(flat)).toBe('my notes');
  });

  it('does not show an unrelated flat source as the installed package of a stale lock', async () => {
    files.set(SKILLS_LOCK_PATH, originalLock);
    const flat = '.CodePapr/skills/search.md';
    files.set(flat, 'private');
    await open([{ id: 'search', sourcePath: flat } as SkillDefinition]);
    expect(button('Install')).toBeTruthy();
    await click('Install');
    expect(changes()).toEqual([]);
    expect(files.get(flat)).toBe('private');
  });

  it('never relabels or overwrites a child already managed by another package', async () => {
    const other = { ...record, listingId: 'other', listingName: 'other' };
    files.set(SKILLS_LOCK_PATH, serializeSkillsLock({ version: 1, skills: { other } }));
    files.set(markdown, 'other');
    await open([skill]);
    await click('Install');
    expect(changes()).toEqual([]);
    expect(files.get(markdown)).toBe('other');
    expect(container.textContent).toContain('search');
  });

  it('lets users browse without a workspace and prevents writes until one is selected', async () => {
    await open();
    await switchWorkspace('');
    await click('Install');
    expect(container.textContent).toContain('Open a project workspace');
    expect(changes()).toEqual([]);
    expect(mock.plan).not.toHaveBeenCalled();
  });

  it('does not clear the lock, enablement or a sibling flat file when uninstall fails', async () => {
    files.set(SKILLS_LOCK_PATH, originalLock);
    files.set(markdown, 'v1');
    files.set('.CodePapr/skills/search.md', 'private');
    const invoke = mock.invoke.getMockImplementation()!;
    mock.invoke.mockImplementation(async (cmd, args) => {
      if (cmd.startsWith('delete_workspace')) throw new Error('permission denied');
      return invoke(cmd, args);
    });
    await open([skill]);
    await click('Uninstall');
    expect(container.textContent).toContain('permission denied');
    expect(container.textContent).not.toContain('uninstalled');
    expect(files.get(SKILLS_LOCK_PATH)).toBe(originalLock);
    expect(files.get('.CodePapr/skills/search.md')).toBe('private');
    expect(mock.setEnabled).not.toHaveBeenCalled();
    expect(mock.reload).not.toHaveBeenCalled();
  });

  it('deletes only registered sources and resources, preserving local additions', async () => {
    const resource = '.CodePapr/skills/search/templates/empty.txt';
    const local = '.CodePapr/skills/search/templates/my notes.txt';
    const installed = { ...record, files: { ...record.files, [resource]: 'h' } };
    files.set(SKILLS_LOCK_PATH, serializeSkillsLock({ version: 1, skills: { suite: installed } }));
    files.set(markdown, 'old');
    files.set(resource, '');
    files.set(local, 'mine');
    await open([skill]);
    await click('Uninstall');
    expect(window.confirm).toHaveBeenCalledWith(expect.stringMatching(/other files/i));
    expect(changes().some(([cmd]) => cmd === 'delete_workspace_dir')).toBe(false);
    expect(files.has(markdown)).toBe(false);
    expect(files.has(resource)).toBe(false);
    expect(files.get(local)).toBe('mine');
    expect(JSON.parse(files.get(SKILLS_LOCK_PATH)!).skills).toEqual({});
  });

  it('restores already removed files if a later child cannot be removed', async () => {
    const second = skillMarkdownPath('writer');
    const installed = { ...record, skillIds: ['search', 'writer'], files: { ...record.files, [second]: 'h' } };
    files.set(SKILLS_LOCK_PATH, serializeSkillsLock({ version: 1, skills: { suite: installed } }));
    files.set(markdown, '');
    files.set(second, 'keep');
    const invoke = mock.invoke.getMockImplementation()!;
    mock.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'delete_workspace_file' && args.relativePath === second) throw new Error('busy');
      return invoke(cmd, args);
    });
    await open([skill]);
    await click('Uninstall');
    expect(container.textContent).toContain('busy');
    expect(files.get(markdown)).toBe('');
    expect(files.get(second)).toBe('keep');
    expect(JSON.parse(files.get(SKILLS_LOCK_PATH)!).skills.suite.skillIds).toEqual(['search', 'writer']);
    expect(mock.setEnabled).not.toHaveBeenCalled();
  });

  it('finishes an in-flight uninstall in the original project without changing the new project', async () => {
    files.set(SKILLS_LOCK_PATH, originalLock);
    files.set(markdown, 'old');
    const invoke = mock.invoke.getMockImplementation()!;
    let finish!: () => void;
    mock.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'delete_workspace_file') {
        await new Promise<void>(resolve => { finish = resolve; });
      }
      return invoke(cmd, args);
    });
    await open([skill]);
    await click('Uninstall');
    await switchWorkspace('/b');
    await act(async () => { finish(); });
    expect(changes().every(([, args]) => args.workspacePath === '/a')).toBe(true);
    expect(files.has(markdown)).toBe(false);
    expect(JSON.parse(files.get(SKILLS_LOCK_PATH)!).skills).toEqual({});
    expect(mock.setEnabled).not.toHaveBeenCalled();
    expect(mock.reload).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('uninstalled');
  });

  it('deletes only the legacy flat file even if an unrelated namesake folder exists', async () => {
    const flat = '.CodePapr/skills/suite.md';
    files.set(flat, 'old');
    await open([{ id: 'suite', sourcePath: flat } as SkillDefinition]);
    await click('Uninstall');
    expect(changes().map(([cmd]) => cmd)).toEqual(['delete_workspace_file']);
    expect(files.has(flat)).toBe(false);
    expect(mock.setEnabled).toHaveBeenCalledWith('suite', null);
    expect(mock.reload).toHaveBeenCalledWith('/a');
  });

  it('requires confirmation to migrate a legacy flat skill and never revives it after uninstall', async () => {
    const flat = '.CodePapr/skills/suite.md';
    const source = skillMarkdownPath('suite');
    files.set(flat, 'old');
    mock.plan.mockResolvedValue({ ok: true, plan: {
      skillFiles: [{ skillId: 'suite', relativePath: source, content: 'next' }], extraFiles: [],
    } });
    await open([{ id: 'suite', sourcePath: flat } as SkillDefinition]);
    vi.mocked(window.confirm).mockReturnValue(false);
    await click('Update');
    expect(changes()).toEqual([]);
    vi.mocked(window.confirm).mockReturnValue(true);
    await click('Update');
    expect(files.has(flat)).toBe(false);
    expect(files.get(source)).toBe('next');
    await act(async () => {
      useAgentStore.setState({ _skillDefinitions: [{ id: 'suite', sourcePath: source } as SkillDefinition] });
    });
    await click('Uninstall');
    expect(files.has(source)).toBe(false);
    expect(files.has(flat)).toBe(false);
  });

  it('requires confirmation for resource overwrites and coalesces immediate double clicks', async () => {
    const resource = { relativePath: '.CodePapr/skills/search/templates/sample.txt', content: 'example' };
    files.set(resource.relativePath, 'mine');
    mock.plan.mockResolvedValue({ ok: true, plan: { ...plan, extraFiles: [resource] } });
    vi.mocked(window.confirm).mockReturnValue(false);
    await open();
    expect(container.querySelector('button button')).toBeNull();
    await act(async () => { const install = button('Install'); install.click(); install.click(); });
    expect(mock.plan).toHaveBeenCalledTimes(1);
    expect(window.confirm).toHaveBeenCalledOnce();
    expect(changes()).toEqual([]);
    vi.mocked(window.confirm).mockReturnValue(true);
    await click('Install');
    expect(files.get(resource.relativePath)).toBe('example');
    expect(Object.keys(JSON.parse(files.get(SKILLS_LOCK_PATH)!).skills.suite.files)).toContain(resource.relativePath);
  });

  it('does not leave a partial update when saving the installation record fails', async () => {
    files.set(markdown, 'original');
    files.set(SKILLS_LOCK_PATH, originalLock);
    const invoke = mock.invoke.getMockImplementation()!;
    mock.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'write_text_file' && args.relativePath === SKILLS_LOCK_PATH) throw new Error('disk full');
      return invoke(cmd, args);
    });
    await open([skill]);
    await click('Update');
    expect(container.textContent).toContain('disk full');
    expect(files.get(markdown)).toBe('original');
    expect(mock.reload).not.toHaveBeenCalled();
  });

  it.each(['Update', 'Uninstall'])('preserves edits made by another window just before %s', async action => {
    files.set(markdown, 'original');
    files.set(SKILLS_LOCK_PATH, originalLock);
    const invoke = mock.invoke.getMockImplementation()!;
    mock.invoke.mockImplementation(async (cmd, args) => {
      if (args.relativePath === markdown && /^(write|delete)/.test(cmd)) files.set(markdown, 'external change');
      return invoke(cmd, args);
    });
    await open([skill]);
    await click(action);
    expect(files.get(markdown)).toBe('external change');
    expect(files.get(SKILLS_LOCK_PATH)).toBe(originalLock);
    expect(container.textContent).toContain('File changed on disk');
    expect(container.textContent).not.toContain('文件已改变');
    expect(mock.reload).not.toHaveBeenCalled();
  });

  it.each(['Update', 'Uninstall'])('rolls back %s if a concurrent operation changed the lock', async action => {
    const original = originalLock + '\r\n';
    const newer = serializeSkillsLock({ version: 1, skills: { suite: { ...record, installedAt: 1234 } } });
    files.set(markdown, '');
    files.set(SKILLS_LOCK_PATH, original);
    const invoke = mock.invoke.getMockImplementation()!;
    mock.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'write_text_file' && args.relativePath === SKILLS_LOCK_PATH) files.set(SKILLS_LOCK_PATH, newer);
      return invoke(cmd, args);
    });
    await open([skill]);
    await click(action);
    expect(files.get(markdown)).toBe('');
    expect(files.get(SKILLS_LOCK_PATH)).toBe(newer);
    expect(changes().map(([, args]) => args.expectedOriginal)).toEqual([
      { content: '' }, { content: original }, { content: action === 'Update' ? 'v2' : null },
    ]);
  });

  it('does not delete a newly installed file that was edited during a rollback', async () => {
    const invoke = mock.invoke.getMockImplementation()!;
    mock.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'write_text_file' && args.relativePath === SKILLS_LOCK_PATH) throw new Error('disk full');
      if (cmd === 'delete_workspace_file' && args.relativePath === markdown) files.set(markdown, 'new external text');
      return invoke(cmd, args);
    });
    await open();
    await click('Install');
    expect(files.get(markdown)).toBe('new external text');
    expect(container.textContent).toContain('disk full');
    expect(container.textContent).toContain('File changed on disk');
  });

  it('shows corrupt lock failures and retries without modifying project files', async () => {
    files.set(SKILLS_LOCK_PATH, '{');
    await open([skill]);
    expect(container.textContent).toContain('skills-lock.json');
    expect(changes()).toEqual([]);
    files.set(SKILLS_LOCK_PATH, originalLock);
    await click('Retry');
    expect(button('Uninstall')).toBeTruthy();
    expect(changes()).toEqual([]);
  });

  it('releases the skill queue before reloading project defaults', async () => {
    mock.reload.mockImplementation(path => ensureDefaultSearchSkill(mock.invoke, path));
    await open();
    await click('Install');
    expect(mock.invoke).toHaveBeenCalledWith('list_workspace_files', expect.objectContaining({ relativePath: '.CodePapr/skills' }));
    expect(container.textContent).toContain('Skill installed');
  });
});
