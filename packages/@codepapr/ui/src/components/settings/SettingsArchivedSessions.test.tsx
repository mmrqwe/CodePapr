// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => ({})),
}));

vi.mock('../../utils/projectStorage', () => ({
  saveProjectStateDirect: vi.fn(async () => undefined),
  saveSession: vi.fn(async () => undefined),
  saveMessageBatch: vi.fn(async () => ({ revision: 'history-revision', changed: true })),
  captureMessageBatchBaseline: vi.fn(() => ({})),
  deleteSessionById: vi.fn(async () => undefined),
  archiveSessionById: vi.fn(async () => undefined),
  restoreSessionById: vi.fn(async () => undefined),
  loadArchivedSessions: vi.fn(async () => []),
  saveProjectMeta: vi.fn(async () => undefined),
  enqueueProjectStateSave: vi.fn(async (_path: string, writer: () => Promise<void>) => {
    await writer();
  }),
  loadSessions: vi.fn(async () => []),
}));

import { normalizeSettings, useAgentStore } from '../../store/agentStore';
import { SettingsArchivedSessions } from './SettingsArchivedSessions';
import { getTranslation } from '../../utils/i18n';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

describe('SettingsArchivedSessions', () => {
  let container: HTMLDivElement;
  let root: Root;
  const t = getTranslation('zh-CN');

  beforeEach(() => {
    useAgentStore.setState((state) => ({
      ...state,
      settings: normalizeSettings({ lang: 'zh-CN' }),
      workspacePath: '/tmp/codepapr-archived',
      sessions: [],
      archivedSessions: [
        {
          id: 's-arch',
          name: '旧任务',
          provider: 'deepseek',
          model: 'deepseek-v4-pro',
          createdAt: 1,
          updatedAt: 1,
          archivedAt: 2,
        },
      ],
      activeSessionId: null,
      messages: [],
      sessionMessages: {},
    }));
    useAgentStore.setState({
      loadArchivedSessions: async () => true,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('列出归档会话并支持恢复', async () => {
    const restore = vi.fn(async () => undefined);
    useAgentStore.setState({ restoreArchivedSession: restore });

    await act(async () => {
      root.render(<SettingsArchivedSessions t={t} currentLang="zh-CN" />);
    });

    expect(container.textContent).toContain('旧任务');
    const restoreButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === t.restoreSession
    );
    await act(async () => {
      restoreButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(restore).toHaveBeenCalledWith('s-arch');
  });

  it('恢复在途时锁住对应条目的两个操作，失败后允许重试', async () => {
    let finish!: () => void;
    const restore = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const archived = useAgentStore.getState().archivedSessions[0]!;
    useAgentStore.setState({
      restoreArchivedSession: restore,
      archivedSessions: [archived, { ...archived, id: 'other', name: '另一会话' }],
    });
    await act(async () => { root.render(<SettingsArchivedSessions t={t} currentLang="zh-CN" />); });
    const [start, remove, other] = Array.from(container.querySelectorAll('button'));
    await act(async () => { start.click(); });
    expect(start.getAttribute('aria-busy')).toBe('true');
    expect(start.disabled).toBe(true);
    expect(remove.disabled).toBe(true);
    expect(other.disabled).toBe(false);
    await act(async () => { start.click(); remove.click(); });
    expect(restore).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => { finish(); });
    expect(start.disabled).toBe(false);
    expect(remove.disabled).toBe(false);
  });

  it('归档加载失败显示重试，避免将读取失败当作没有会话', async () => {
    useAgentStore.setState({ loadArchivedSessions: vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true) });
    await act(async () => { root.render(<SettingsArchivedSessions t={t} currentLang="zh-CN" />); });
    expect(container.textContent).not.toContain(t.noArchivedSessions);
    expect(Array.from(container.querySelectorAll('button'), (button) => button.textContent))
      .not.toContain(t.deleteArchivedSession);
    await act(async () => { container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click(); });
    expect(container.textContent).toContain('旧任务');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('永久删除前需要确认', async () => {
    const remove = vi.fn();
    useAgentStore.setState({ deleteArchivedSession: remove });

    await act(async () => {
      root.render(<SettingsArchivedSessions t={t} currentLang="zh-CN" />);
    });

    const deleteButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === t.deleteArchivedSession
    );
    await act(async () => {
      deleteButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const dialog = () => container.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog()?.textContent).toContain('旧任务');
    expect(dialog()?.textContent).toContain('本地附件文件会保留');
    await act(async () => {
      dialog()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(dialog()).toBeNull();
    expect(remove).not.toHaveBeenCalled();

    await act(async () => {
      deleteButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      dialog()?.querySelector<HTMLButtonElement>('[data-action="confirm-delete"]')?.click();
    });
    expect(remove).toHaveBeenCalledWith('s-arch');
  });

  it('刷新归档列表后旧确认框不能删除同 ID 的新会话', async () => {
    const remove = vi.fn();
    useAgentStore.setState({ deleteArchivedSession: remove });
    await act(async () => { root.render(<SettingsArchivedSessions t={t} currentLang="zh-CN" />); });
    const button = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === t.deleteArchivedSession);
    await act(async () => { button?.click(); });
    const confirm = container.querySelector<HTMLButtonElement>('[data-action="confirm-delete"]')!;
    expect(confirm).not.toBeNull();
    await act(async () => {
      useAgentStore.setState((s) => ({ archivedSessions: [{ ...s.archivedSessions[0], name: '替换' }] }));
      confirm.click();
    });
    expect(remove).not.toHaveBeenCalled();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });
});
