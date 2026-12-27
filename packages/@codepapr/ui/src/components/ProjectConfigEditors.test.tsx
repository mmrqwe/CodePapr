// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasUnsavedDrafts } from '../hooks/useUnsavedDraft';
import { queueSkillOperation } from '../utils/projectConfigFiles';
import { ensureDefaultSearchSkill } from '../utils/projectConfigLoader';
import { SKILLS_LOCK_PATH, skillMarkdownPath } from '../utils/skillsLock';
import { ProjectConfigModal } from './ProjectConfigModal';

const mock = vi.hoisted(() => ({
  invoke: vi.fn(), reload: vi.fn(), note: vi.fn(), setEnabled: vi.fn(), revision: 0,
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mock.invoke }));
vi.mock('../store/agentStore', async () => {
  const { create } = await import('zustand');
  return {
    useAgentStore: create(() => ({
      settings: { lang: 'zh-CN' }, skillEnabledById: {},
      _loadProjectConfig: mock.reload, setSkillEnabledState: mock.setEnabled, noteWorkspaceMutation: mock.note,
    })),
    getWorkspaceSelectionRevision: () => mock.revision,
  };
});
vi.mock('monaco-editor/esm/vs/editor/contrib/find/browser/findController', () => ({}));
vi.mock('./MonacoTextEditor', () => ({
  MonacoTextEditor: ({ value, onChange, readOnly }: {
    value: string; onChange: (value: string) => void; readOnly?: boolean;
  }) => <textarea readOnly={readOnly} value={value} onChange={event => onChange(event.target.value)} />,
}));

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
const rules = '.CodePapr/AGENTS.md';
const search = skillMarkdownPath('search');
const skillsLock = (ids: string[]) => JSON.stringify({
  version: 1, skills: Object.fromEntries(ids.map(id => [id, {
    listingId: id, skillIds: [id], files: { [skillMarkdownPath(id)]: 'h' },
  }])),
});

describe('ProjectConfigModal editor lifecycle', () => {
  let root: Root;
  let container: HTMLDivElement;
  let files: Map<string, string>;

  const render = (workspacePath = '/a', skillMarketOpen = false) => act(async () => {
    root.render(<ProjectConfigModal workspacePath={workspacePath} lang="zh-CN" onClose={vi.fn()}
      skillMarketOpen={skillMarketOpen} onOpenSkillMarket={vi.fn()} />);
  });
  const button = (name: string) => {
    const target = [...container.querySelectorAll('button')].find(item => item.textContent === name || item.title === name);
    if (!target) throw new Error(`Missing ${name} in ${container.textContent}`);
    return target;
  };
  const click = (name: string) => act(async () => { button(name).click(); });
  const editor = () => container.querySelector('textarea')!;
  const type = async (input: HTMLTextAreaElement | HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const changes = () => mock.invoke.mock.calls.filter(([cmd]) => /^(write|delete)/.test(cmd));
  const pressSave = async (modifiers: KeyboardEventInit, target: HTMLElement = editor()) => {
    const key = new KeyboardEvent('keydown', { key: 's', cancelable: true, bubbles: true, ...modifiers });
    await act(async () => { target.dispatchEvent(key); });
    return key.defaultPrevented;
  };

  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    files = new Map([
      [rules, 'rules'], [search, 'search text'], ['.CodePapr/agents/worker.md', 'worker text'],
      ['.CodePapr/commands/ship.md', 'ship text'], [SKILLS_LOCK_PATH, skillsLock(['search'])],
    ]);
    mock.invoke.mockImplementation(async (cmd, { relativePath, content, expectedOriginal }) => {
      if (cmd === 'list_workspace_files') return {
        entries: [...files.keys()].filter(path => path.startsWith(relativePath + '/')).map(path => ({ path })),
      };
      if (cmd === 'read_text_file') {
        if (!files.has(relativePath)) throw new Error('No such file (os error 2)');
        return { content: files.get(relativePath) };
      }
      if (cmd === 'write_text_file') {
        if (expectedOriginal && (files.get(relativePath) ?? null) !== expectedOriginal.content) {
          throw new Error('FILE_WRITE_CONFLICT');
        }
        files.set(relativePath, content);
      }
      if (cmd === 'delete_workspace_dir') return files.delete(relativePath + '/SKILL.md');
      if (cmd === 'delete_workspace_file') {
        if (expectedOriginal && files.get(relativePath) !== expectedOriginal.content) throw new Error('FILE_WRITE_CONFLICT');
        return files.delete(relativePath);
      }
      return true;
    });
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    vi.restoreAllMocks();
  });

  it('keeps a dirty editor when Escape is cancelled, then closes with confirmation', async () => {
    const close = vi.fn();
    await act(async () => root.render(<ProjectConfigModal workspacePath="/a" lang="zh-CN" onClose={close} />));
    expect(hasUnsavedDrafts()).toBe(false);
    await type(editor(), 'edited fixture');
    const escape = () => act(async () => {
      editor().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    vi.mocked(window.confirm).mockReturnValueOnce(false);
    await escape();
    expect(window.confirm).toHaveBeenCalledOnce();
    expect(editor().value).toBe('edited fixture');
    expect(hasUnsavedDrafts()).toBe(true);
    expect(close).not.toHaveBeenCalled();
    await escape();
    expect(close).toHaveBeenCalledOnce();
    expect(changes()).toEqual([]);
  });

  it('only reads visible configuration files, even on a Strict Mode mount', async () => {
    await act(async () => root.render(<StrictMode><ProjectConfigModal workspacePath="/a" onClose={vi.fn()} /></StrictMode>));
    expect(editor().value).toBe('rules');
    expect(mock.invoke.mock.calls.map(([, args]) => args.relativePath)).toEqual([rules]);
    await click('Skills');
    await click('Commands');
    await click('Skills');
    const lists = mock.invoke.mock.calls.filter(([cmd]) => cmd === 'list_workspace_files');
    expect(lists.map(([, args]) => args.relativePath)).toEqual(['.CodePapr/skills', '.CodePapr/commands']);
    expect(mock.invoke.mock.calls.filter(([, args]) => args.maxBytes === 8192)).toHaveLength(1);
  });

  it('isolates a pending directory error to its own tab and retries on return', async () => {
    let fail!: () => void;
    await render();
    mock.invoke.mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject(new Error('Agent directory unavailable'));
    }));
    await click('自定义 Agent');
    await click('Commands');
    await type(editor(), 'unsaved command');
    await act(async () => fail());
    expect(editor().value).toBe('unsaved command');
    expect(container.querySelector('[role=alert]')).toBeNull();
    await click('自定义 Agent');
    expect(editor().value).toBe('worker text');
  });

  it.each([
    ['自定义 Agent', '.CodePapr/agents/worker.md'],
    ['Commands', '.CodePapr/commands/ship.md'],
  ])('does not delete a %s file replaced on disk while editing', async (tab, path) => {
    await render();
    await click(tab);
    await type(editor(), 'local draft');
    files.set(path, 'external revision');
    await click('删除');
    expect(changes()).toEqual([]);
    expect(files.get(path)).toBe('external revision');
    expect(editor().value).toBe('local draft');
    expect(container.querySelector('[role=alert]')?.textContent).toContain(path);
    expect(mock.reload).not.toHaveBeenCalled();
  });

  it.each([
    ['自定义 Agent', '.CodePapr/agents/audit.MD', '保存 Agent'],
    ['Commands', '.CodePapr/commands/audit.MD', '保存命令'],
  ])('preserves the exact Markdown filename when opening, saving and recreating a %s', async (tab, path, save) => {
    files.set(path, 'external template');
    await render();
    await click(tab);
    expect(editor().value).toBe('external template');
    await type(editor(), 'updated template');
    await click(save);
    expect(files.get(path)).toBe('updated template');
    await type(container.querySelector('input')!, 'audit');
    vi.mocked(window.confirm).mockReturnValueOnce(false);
    await click('创建');
    expect(changes().map(([, args]) => args.relativePath)).toEqual([path]);
    expect(files.has(path.replace('.MD', '.md'))).toBe(false);
    expect(editor().value).toBe('updated template');
  });

  it.each([
    [rules, rules, '保存规则'],
    ['Skills', search, '保存 Skill'],
    ['自定义 Agent', '.CodePapr/agents/worker.md', '保存 Agent'],
    ['Commands', '.CodePapr/commands/ship.md', '保存命令'],
  ])('blocks partial content and permits full saves in %s', async (tab, path, save) => {
    const invoke = mock.invoke.getMockImplementation()!;
    mock.invoke.mockImplementation(async (cmd, args) =>
      cmd === 'read_text_file' && args.relativePath === path && args.maxBytes !== 8192
        ? { content: 'partial', truncatedByBytes: true } : invoke(cmd, args));
    await render();
    await click(tab);
    expect(editor().readOnly).toBe(true);
    expect(container.textContent).toContain('不完整');
    expect(button(save).disabled).toBe(true);
    await click(save);
    expect(changes()).toEqual([]);
    mock.invoke.mockImplementation(invoke);
    await render('/b');
    await click(tab);
    expect(editor().value).toBe(files.get(path));
    await type(editor(), 'new text');
    await click(save);
    expect(files.get(path)).toBe('new text');
    expect(mock.reload).toHaveBeenCalledWith('/b');
  });

  it('does not enable template writes on permission errors', async () => {
    const invoke = mock.invoke.getMockImplementation()!;
    mock.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'read_text_file' && args.relativePath === rules) throw new Error('access denied');
      return invoke(cmd, args);
    });
    await render();
    expect(container.textContent).toContain('access denied');
    expect(button('保存规则').disabled).toBe(true);
    await click('保存规则');
    expect(changes()).toEqual([]);
  });

  it.each([
    ['自定义 Agent', '.CodePapr/agents/helper.md', 'mode: subagent'],
    ['Commands', '.CodePapr/commands/helper.md', '$ARGUMENTS'],
  ])('creates, selects, and confirms deletion of a %s without touching another file', async (tab, path, expected) => {
    await render();
    await click(tab);
    const old = editor().value;
    await type(container.querySelector('input')!, 'helper');
    await click('创建');
    expect(files.get(path)).toContain(expected);
    expect(editor().value).toBe(files.get(path));
    vi.mocked(window.confirm).mockReturnValue(false);
    await click('删除');
    expect(files.get(path)).toContain(expected);
    vi.mocked(window.confirm).mockReturnValue(true);
    await click('删除');
    expect(files.has(path)).toBe(false);
    expect(editor().value).toBe(old);
    expect(changes().map(([, args]) => args.relativePath)).toEqual([path, path]);
  });

  it('ignores a previous selection that finishes after another file is open', async () => {
    const invoke = mock.invoke.getMockImplementation()!;
    const second = skillMarkdownPath('writer');
    files.set(second, 'writer text');
    let finish!: () => void;
    mock.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'read_text_file' && args.relativePath === search && args.maxBytes === 300_000) {
        return new Promise(resolve => { finish = () => resolve({ content: 'delayed' }); });
      }
      return invoke(cmd, args);
    });
    await render();
    await click('Skills');
    expect(button('保存 Skill').disabled).toBe(true);
    await click(second);
    await type(editor(), 'local draft');
    await act(async () => { finish(); });
    expect(editor().value).toBe('local draft');
    await click('保存 Skill');
    expect(files.get(second)).toBe('local draft');
  });

  it('keeps drafts on cancelled creates and protects concurrent edits on disk', async () => {
    await render();
    await click('Skills');
    await type(editor(), 'local draft');
    vi.mocked(window.confirm).mockReturnValue(false);
    await click('创建');
    expect(changes()).toEqual([]);
    expect(editor().value).toBe('local draft');
    files.set(search, 'disk version');
    await click('保存 Skill');
    expect(changes()).toEqual([]);
    expect(files.get(search)).toBe('disk version');
    expect(editor().value).toBe('local draft');
    vi.mocked(window.confirm).mockReturnValue(true);
    await click('保存 Skill');
    expect(files.get(search)).toBe('local draft');
  });

  it('keeps local and remote changes if another writer saves while the overwrite prompt is open', async () => {
    await render();
    await type(editor(), 'local rules');
    files.set(rules, 'version reviewed');
    vi.mocked(window.confirm).mockImplementationOnce(() => {
      files.set(rules, 'later version');
      return true;
    });
    await click('保存规则');
    expect(files.get(rules)).toBe('later version');
    expect(changes()[0][1].expectedOriginal).toEqual({ content: 'version reviewed' });
    expect(mock.reload).not.toHaveBeenCalled();
    expect(container.querySelector('[role=alert]')?.textContent).toContain('已变更');
    expect(editor().value).toBe('local rules');
    await click('保存规则');
    expect(window.confirm).toHaveBeenCalledTimes(2);
    expect(files.get(rules)).toBe('local rules');
    expect(mock.reload).toHaveBeenCalledOnce();
  });

  it.each([null, ''])('guards an ordinary save against replacement of a %j original', async (original) => {
    if (original === null) files.delete(rules);
    else files.set(rules, original);
    await render();
    await type(editor(), 'draft');
    const invoke = mock.invoke.getMockImplementation()!;
    mock.invoke.mockImplementation(async (command, args) => {
      if (command === 'write_text_file') files.set(rules, original === null ? '' : 'written elsewhere');
      return invoke(command, args);
    });
    await click('保存规则');
    expect(files.get(rules)).toBe(original === null ? '' : 'written elsewhere');
    expect(changes()[0][1].expectedOriginal).toEqual({ content: original });
    expect(hasUnsavedDrafts()).toBe(true);
    expect(editor().value).toBe('draft');
    expect(mock.note).not.toHaveBeenCalled();
    expect(window.confirm).not.toHaveBeenCalled();
  });

  it('does not overwrite an agent created by another window during creation', async () => {
    await render();
    await click('自定义 Agent');
    const invoke = mock.invoke.getMockImplementation()!;
    const path = '.CodePapr/agents/reviewer.md';
    mock.invoke.mockImplementation(async (command, args) => {
      if (command === 'write_text_file') files.set(path, 'from another window');
      return invoke(command, args);
    });
    await click('创建');
    expect(files.get(path)).toBe('from another window');
    expect(changes()[0][1].expectedOriginal).toEqual({ content: null });
    expect(container.querySelector('[role=alert]')?.textContent).toContain('已变更');
    expect(editor().value).toBe('worker text');
  });

  it('protects a command replaced after the last read but before deletion', async () => {
    await render();
    await click('Commands');
    const path = '.CodePapr/commands/ship.md';
    const invoke = mock.invoke.getMockImplementation()!;
    mock.invoke.mockImplementation(async (command, args) => {
      if (command === 'delete_workspace_file') files.set(path, 'a new command');
      return invoke(command, args);
    });
    await click('删除');
    expect(files.get(path)).toBe('a new command');
    expect(editor().value).toBe('ship text');
    expect(container.querySelector('[role=alert]')?.textContent).toContain('已变更');
    expect(mock.note).not.toHaveBeenCalled();
  });

  it('reloads an updated skill when the market closes even if its path did not change', async () => {
    await render();
    await click('Skills');
    expect(editor().value).toBe('search text');
    await render('/a', true);
    files.set(search, 'version 2');
    await render('/a', false);
    expect(editor().value).toBe('version 2');
  });

  it('preserves unsaved text across a failed save and writes it once on double-click retry', async () => {
    await render();
    await type(editor(), 'new rules');
    const invoke = mock.invoke.getMockImplementation()!;
    mock.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'write_text_file') throw new Error('out of space');
      return invoke(cmd, args);
    });
    await click('保存规则');
    expect(editor().value).toBe('new rules');
    expect(files.get(rules)).toBe('rules');
    expect(container.textContent).toContain('out of space');
    expect(mock.reload).not.toHaveBeenCalled();
    mock.invoke.mockImplementation(invoke);
    await act(async () => { const save = button('保存规则'); save.click(); save.click(); });
    expect(changes()).toHaveLength(2);
    expect(files.get(rules)).toBe('new rules');
    expect(mock.reload).toHaveBeenCalledTimes(1);
  });

  it('stops reporting saved once the user edits the same document again', async () => {
    await render();
    await type(editor(), 'v2');
    await click('保存规则');
    expect(container.textContent).toContain('已保存');
    await type(editor(), 'v3');
    expect(container.textContent).not.toContain('已保存');
    expect(container.querySelector('[role=status]')?.textContent).toContain('未保存');
    expect(hasUnsavedDrafts()).toBe(true);
    expect(files.get(rules)).toBe('v2');
    await type(editor(), 'v2');
    expect(hasUnsavedDrafts()).toBe(false);
    expect(container.textContent).not.toContain('未保存');
  });

  it('handles Ctrl/Cmd+S only in the editor, respecting retries, IME and the external-change check', async () => {
    await render();
    await click('Commands');
    const path = '.CodePapr/commands/ship.md';
    await type(editor(), 'edited command');
    expect(await pressSave({ ctrlKey: true }, container.querySelector('input')!)).toBe(false);
    for (const event of [{ ctrlKey: true, shiftKey: true }, { ctrlKey: true, altKey: true },
      { metaKey: true, isComposing: true }, { ctrlKey: true, keyCode: 229 }]) {
      expect(await pressSave(event)).toBe(false);
    }
    expect(await pressSave({ ctrlKey: true, repeat: true })).toBe(true);
    expect(changes()).toEqual([]);
    files.set(path, 'external');
    vi.mocked(window.confirm).mockReturnValueOnce(false);
    expect(await pressSave({ ctrlKey: true })).toBe(true);
    expect(window.confirm).toHaveBeenCalledOnce();
    expect(files.get(path)).toBe('external');
    expect(editor().value).toBe('edited command');
    expect(await pressSave({ metaKey: true })).toBe(true);
    expect(files.get(path)).toBe('edited command');
    expect(changes()).toHaveLength(1);
    expect(hasUnsavedDrafts()).toBe(false);
  });

  it('never saves a draft larger than the byte limit for reopening it, including multibyte characters', async () => {
    await render();
    const limit = '文'.repeat(100_000);
    await type(editor(), limit + '!');
    await click('保存规则');
    expect(changes()).toHaveLength(0);
    expect(files.get(rules)).toBe('rules');
    expect(hasUnsavedDrafts()).toBe(true);
    expect(container.querySelector('[role=alert]')?.textContent).toContain('300,000');
    expect(editor().value).toBe(limit + '!');
    await type(editor(), limit);
    await click('保存规则');
    expect(changes()).toHaveLength(1);
    expect(files.get(rules)?.length).toBe(100_000);
    expect(container.querySelector('[role=alert]')).toBeNull();
  });

  it('retries the failed document in place without making a partial read editable', async () => {
    mock.invoke.mockResolvedValueOnce({ content: 'first line', truncatedByRange: true });
    await render();
    expect(editor().readOnly).toBe(true);
    expect(editor().value).toBe('');
    await pressSave({ ctrlKey: true });
    expect(changes()).toHaveLength(0);
    await click('重试');
    expect(editor().readOnly).toBe(false);
    expect(editor().value).toBe('rules');
    expect(container.querySelector('[role=alert]')).toBeNull();
  });

  it('does not delete a skill replaced by a market operation while the editor was open', async () => {
    await render();
    await click('Skills');
    files.set(search, 'replacement');
    await click('删除');
    expect(changes()).toEqual([]);
    expect(files.get(search)).toBe('replacement');
    expect(container.textContent).toContain(search);
    expect(mock.setEnabled).not.toHaveBeenCalled();
  });

  it('checks the lock before deletion and preserves unrelated concurrent installs', async () => {
    await render();
    await click('Skills');
    files.set(SKILLS_LOCK_PATH, '{');
    await click('删除');
    expect(changes()).toEqual([]);
    expect(container.textContent).toContain('skills-lock.json');
    let finish!: () => void;
    const pending = queueSkillOperation('/a', () => new Promise<void>(resolve => {
      finish = () => { files.set(SKILLS_LOCK_PATH, skillsLock(['search', 'new'])); resolve(); };
    }));
    await click('删除');
    expect(changes()).toEqual([]);
    await act(async () => { finish(); await pending; });
    expect(Object.keys(JSON.parse(files.get(SKILLS_LOCK_PATH)!).skills)).toEqual(['new']);
    expect(files.has(search)).toBe(false);
  });

  it('blocks accidental parent-directory writes and refreshes an intentional replacement', async () => {
    await render();
    await click('Skills');
    const input = container.querySelector<HTMLInputElement>('input[placeholder="search"]')!;
    await type(input, '..');
    await click('创建');
    expect(changes()).toEqual([]);
    await type(input, 'search');
    await click('创建');
    expect(editor().value).toBe(files.get(search));
    expect(editor().value).toContain('name: search');
  });

  it('releases the skill queue before reloading project defaults', async () => {
    mock.reload.mockImplementation(path => ensureDefaultSearchSkill(mock.invoke, path));
    await render();
    await click('Skills');
    await click('保存 Skill');
    expect(container.textContent).toContain('已保存');
    expect(editor().readOnly).toBe(false);
  });
});
