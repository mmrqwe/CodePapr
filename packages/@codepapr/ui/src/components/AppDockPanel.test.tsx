// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(async (_command?: string): Promise<unknown> => undefined),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  save: vi.fn(async () => null),
}));

import { normalizeSettings, useAgentStore } from '../store/agentStore';
import { save } from '@tauri-apps/plugin-dialog';
import { beginAppWorkspace, replaceVisibleApp } from '../papr/appWorkspaceLifecycle';
import { useAppRuntimeStore } from '../store/appRuntimeStore';
import { AppDockPanel } from './AppDockPanel';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

function makeApp(overrides: Record<string, unknown> = {}) {
  return {
    appId: 'app-1',
    title: '我的应用',
    icon: '📊',
    html: '',
    filePath: '/ws/.CodePapr/apps/app-1/index.html',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe('AppDockPanel', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(async () => undefined);
    useAgentStore.setState((state) => ({
      ...state,
      settings: normalizeSettings({ lang: 'zh-CN' }),
      workspacePath: '/ws',
    }));
    useAppRuntimeStore.setState({
      apps: [makeApp()],
      activeAppId: 'app-1',
      openedAppId: null,
      pinnedPluginIds: [],
      overlayLayouts: {},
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
    useAppRuntimeStore.setState({
      apps: [],
      activeAppId: null,
      openedAppId: null,
      pinnedPluginIds: [],
      overlayLayouts: {},
    });
    vi.restoreAllMocks();
  });

  function renderPanel(): void {
    act(() => {
      root.render(<AppDockPanel lang="zh-CN" />);
    });
  }

  const selectRow = (name: string) => container.querySelector<HTMLButtonElement>(`button[aria-pressed][aria-label="${name}"]`);

  async function clickAction(label: string): Promise<void> {
    const row = selectRow('我的应用');
    if (!row) throw new Error('App row not found');
    act(() => {
      row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const button = Array.from(container.querySelectorAll('button')).find(
      (el) =>
        el.textContent?.includes(label) ||
        el.getAttribute('title')?.includes(label) ||
        el.getAttribute('aria-label')?.includes(label),
    );
    if (!button) throw new Error(`Missing button: ${label}`);
    act(() => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  }

  const clickDelete = () => clickAction('删除');

  it.each(['workspace', 'market'])('导出路径确认期间应用被替换（%s）不应写入其他副本', async (change) => {
    let finish!: (path: string) => void;
    vi.mocked(save).mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
    renderPanel();
    await clickAction('导出');
    await act(async () => {
      if (change === 'workspace') {
        beginAppWorkspace();
        useAgentStore.setState({ workspacePath: '/another' });
      } else {
        await replaceVisibleApp('app-1', async () => undefined);
      }
      useAppRuntimeStore.setState({ apps: [makeApp({ title: '新副本' })] });
      finish('/out/old.zip');
    });
    expect(invokeMock).not.toHaveBeenCalledWith('papr_export_app', expect.anything());
    if (change === 'market') expect(container.textContent).toContain('导出失败');
  });

  it('导出中切换项目，旧打包错误不写入新项目', async () => {
    let fail!: (error: Error) => void;
    vi.mocked(save).mockResolvedValueOnce('/out/chart.zip');
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === 'papr_export_app') {
        return new Promise<never>((_, reject) => { fail = reject; });
      }
    });
    renderPanel();
    await clickAction('导出');
    await act(async () => {});
    expect(invokeMock).toHaveBeenCalledWith('papr_export_app', {
      workspacePath: '/ws', appId: 'app-1', destZip: '/out/chart.zip',
    });
    act(() => {
      beginAppWorkspace();
      useAgentStore.setState({ workspacePath: '/another' });
    });
    await act(async () => { fail(new Error('old export error')); });
    expect(container.textContent).not.toContain('old export error');
  });

  function confirmDialogButton(): HTMLButtonElement {
    const button = container.querySelector<HTMLButtonElement>('[data-action="confirm-delete"]');
    if (!button) throw new Error('Confirm delete button not found');
    return button;
  }

  function cancelDialogButton(): HTMLButtonElement {
    const button = Array.from(container.querySelectorAll('button')).find(
      (el) => el.textContent?.trim() === '取消',
    );
    if (!button) throw new Error('Cancel delete button not found');
    return button;
  }

  it('N13：确认后删除成功才从 UI 移除', async () => {
    renderPanel();
    await clickDelete();
    act(() => {
      confirmDialogButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(invokeMock).toHaveBeenCalledWith('papr_delete_app', { appId: 'app-1' });
    expect(useAppRuntimeStore.getState().apps).toHaveLength(0);
  });

  it('N13：取消确认时不做任何事', async () => {
    renderPanel();
    await clickDelete();
    act(() => {
      cancelDialogButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(invokeMock).not.toHaveBeenCalledWith('papr_delete_app', expect.anything());
    expect(useAppRuntimeStore.getState().apps).toHaveLength(1);
  });

  it('N13：删除失败时 app 保留在 UI 并显示错误（不假删除）', async () => {
    invokeMock.mockImplementation(async (command?: string) => {
      if (command === 'papr_delete_app') {
        throw new Error('permission denied');
      }
      return undefined;
    });
    renderPanel();
    await clickDelete();
    act(() => {
      confirmDialogButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // 目录仍在磁盘：app 必须保留在列表中，否则下次启动又被扫描回来
    expect(useAppRuntimeStore.getState().apps).toHaveLength(1);
    expect(container.textContent).toContain('删除应用失败');
  });

  it('N18：后端未启动时双击会先启动再打开；启动失败则留在 dock', async () => {
    invokeMock.mockImplementation(async (command?: string) => {
      if (command === 'papr_get_app_settings') return { defaultLocal: 'none', defaultNetwork: false, appOverrides: {} };
      if (command === 'install_app_npm_deps') return 'skipped';
      if (command === 'allocate_app_port') throw new Error('没有可用的本地端口');
      return undefined;
    });
    useAppRuntimeStore.setState({
      apps: [makeApp({
        command: 'npm',
        args: ['run', 'dev'],
        port: 3000,
        manifestJson: JSON.stringify({ local: 'read', network: false }),
      })],
      activeAppId: 'app-1',
      openedAppId: null,
    });
    renderPanel();

    const row = selectRow('我的应用');
    act(() => {
      row?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(useAppRuntimeStore.getState().openedAppId).toBeNull();
    expect(container.textContent).toMatch(/端口|分配/);
  });

  it('N18：后端未启动时双击启动成功后打开 app', async () => {
    invokeMock.mockImplementation(async (command?: string, args?: Record<string, unknown>) => {
      if (command === 'papr_get_app_settings') return { defaultLocal: 'none', defaultNetwork: false, appOverrides: {} };
      if (command === 'install_app_npm_deps') return 'skipped';
      if (command === 'allocate_app_port') return args?.preferred ?? 3000;
      if (command === 'start_app_background_command') return { pid: 42 };
      if (command === 'check_port_available_structured') return { v4: true, v6: false };
      if (command === 'check_port_owned_by') return true;
      if (command === 'check_port_bind_address') return ['127.0.0.1'];
      if (command === 'check_port_available_detail') return 'listening';
      return undefined;
    });
    useAppRuntimeStore.setState({
      apps: [makeApp({
        command: 'npm',
        args: ['run', 'dev'],
        port: 3000,
        manifestJson: JSON.stringify({ local: 'read', network: false }),
      })],
      activeAppId: 'app-1',
      openedAppId: null,
    });
    renderPanel();

    const row = selectRow('我的应用');
    act(() => {
      row?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });

    expect(invokeMock).toHaveBeenCalledWith(
      'start_app_background_command',
      expect.objectContaining({ command: 'npm' }),
    );
    expect(useAppRuntimeStore.getState().openedAppId).toBe('app-1');
    expect(useAppRuntimeStore.getState().apps[0]?.pid).toBe(42);
  });

  it('N18：后端已运行时双击正常打开 app', async () => {
    useAppRuntimeStore.setState({
      apps: [makeApp({ command: 'npm', args: ['run', 'dev'], port: 3000, pid: 42, url: 'http://127.0.0.1:3000' })],
      activeAppId: 'app-1',
      openedAppId: null,
    });
    renderPanel();

    const row = selectRow('我的应用');
    act(() => {
      row?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(useAppRuntimeStore.getState().openedAppId).toBe('app-1');
  });

  it('N18：无后端 app（纯静态）双击直接打开', async () => {
    useAppRuntimeStore.setState({
      apps: [makeApp()],
      activeAppId: 'app-1',
      openedAppId: null,
    });
    renderPanel();

    const row = selectRow('我的应用');
    act(() => {
      row?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(useAppRuntimeStore.getState().openedAppId).toBe('app-1');
  });

  it('纯前端 app 用就绪态灰点，不用红点', () => {
    useAppRuntimeStore.setState({
      apps: [makeApp()],
      activeAppId: 'app-1',
      openedAppId: null,
    });
    renderPanel();
    const dot = container.querySelector('span[title="就绪"]');
    expect(dot).toBeTruthy();
    expect(dot?.className).toContain('bg-fg-muted');
    expect(dot?.className).not.toContain('bg-danger');
  });

  it('有后端且未运行时用红点「已停止」', () => {
    useAppRuntimeStore.setState({
      apps: [makeApp({ command: 'node', port: 3000 })],
      activeAppId: 'app-1',
      openedAppId: null,
    });
    renderPanel();
    const dot = container.querySelector('span[title="已停止"]');
    expect(dot).toBeTruthy();
    expect(dot?.className).toContain('bg-danger');
  });

  it('插件行显示徽章；钉住打开 overlay 而不是全屏 App', async () => {
    useAppRuntimeStore.setState({
      apps: [
        makeApp({
          appId: 'stock-ticker',
          title: '股票看板',
          manifestJson: JSON.stringify({ spec: 'papr/0.1', name: '股票看板', kind: 'plugin' }),
        }),
      ],
      activeAppId: 'stock-ticker',
      openedAppId: null,
      pinnedPluginIds: [],
    });
    renderPanel();
    expect(container.textContent).toContain('插件');

    const row = selectRow('股票看板');
    if (!row) throw new Error('Plugin row not found');
    act(() => {
      row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const pin = Array.from(container.querySelectorAll('button')).find((el) => el.textContent?.includes('钉住'));
    if (!pin) throw new Error('Pin button not found');
    act(() => {
      pin.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(useAppRuntimeStore.getState().pinnedPluginIds).toEqual(['stock-ticker']);
    expect(useAppRuntimeStore.getState().openedAppId).toBeNull();
  });
});
