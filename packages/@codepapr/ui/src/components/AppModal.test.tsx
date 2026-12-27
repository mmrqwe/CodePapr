// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

import { AppModal } from './AppModal';
import { useAppRuntimeStore } from '../store/appRuntimeStore';
import { useAgentStore } from '../store/agentStore';
import { useCharactersStore } from '../store/charactersStore';
import { usePermissionStore as usePaprPermissionStore } from '../papr/permissionStore';
import type { AppAgentPayload } from '../agent/agentWorkerProtocol';
import { createEmptyCharacter } from '../utils/characterTypes';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function dispatchReadyHandshake(iframe: HTMLIFrameElement | null): void {
  if (!iframe) throw new Error('Expected iframe to exist.');
  const event = new MessageEvent('message', { data: { __papr: true, type: 'papr://app-ready' } });
  Object.defineProperty(event, 'origin', { value: 'codepapr-app://app-1' });
  Object.defineProperty(event, 'source', { value: iframe.contentWindow });
  window.dispatchEvent(event);
}

function dispatchAppMessage(iframe: HTMLIFrameElement | null, data: Record<string, unknown>): void {
  if (!iframe) throw new Error('Expected iframe to exist.');
  const event = new MessageEvent('message', { data: { __papr: true, ...data } });
  Object.defineProperty(event, 'origin', { value: 'codepapr-app://app-1' });
  Object.defineProperty(event, 'source', { value: iframe.contentWindow });
  window.dispatchEvent(event);
}

function dispatchAgentRun(iframe: HTMLIFrameElement | null, reqId = 'run-1'): void {
  dispatchAppMessage(iframe, { reqId, type: 'papr://agent.run', payload: { agent: 'assistant', task: 'do it' } });
}

function openAgentFixture(local: 'none' | 'write', network: boolean, projectMemory = false): void {
  useAppRuntimeStore.setState({
    apps: [{
      appId: 'app-1', title: 'Test App', html: '', filePath: '.CodePapr/apps/app-1/index.html',
      createdAt: 1, updatedAt: 2,
      manifestJson: JSON.stringify({ local, network, agents: [{ name: 'assistant', inheritContext: { projectMemory } }] }),
    }],
    openedAppId: 'app-1',
  });
}

describe('AppModal', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubEnv('TAURI_ENV_PLATFORM', 'macos');
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(null);
    usePaprPermissionStore.getState().setAppSettings({ defaultLocal: 'none', defaultNetwork: false, appOverrides: {} });
    useAppRuntimeStore.setState({
      apps: [],
      activeAppId: null,
      openedAppId: null,
      mountSignal: 0,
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
      mountSignal: 0,
      pinnedPluginIds: [],
      overlayLayouts: {},
    });
    usePaprPermissionStore.getState().clearAll();
    vi.unstubAllEnvs();
  });

  it('uses a literal file name for entries with spaces, plus, percent and fragment characters', async () => {
    const entry = 'views/图 表+1%20#2.html';
    useAppRuntimeStore.getState().mountApp({
      appId: 'chart', title: 'Chart', html: '', filePath: entry,
      manifestJson: JSON.stringify({ name: 'Chart', entry }),
    });
    useAppRuntimeStore.getState().openAppModal('chart');
    await act(async () => { root.render(<AppModal lang="en" />); });
    const src = new URL(container.querySelector('iframe')!.src);
    expect(src.hash).toBe('');
    expect(decodeURIComponent(src.pathname)).toBe('/' + entry);
  });

  it('#15 uses manifest.entry as the iframe entry file, falling back to index.html', async () => {
    useAppRuntimeStore.setState({
      apps: [
        {
          appId: 'app-1',
          title: 'Test App',
          html: '<html></html>',
          filePath: '.CodePapr/apps/app-1/custom.html',
          createdAt: 1,
          updatedAt: 2,
          manifestJson: JSON.stringify({ name: 'Test App', entry: 'custom.html' }),
        },
      ],
      openedAppId: 'app-1',
    });

    await act(async () => {
      root.render(<AppModal lang="en" />);
    });

    const iframe = container.querySelector('iframe');
    expect(iframe?.getAttribute('src')).toBe('codepapr-app://app-1/custom.html');
    expect(iframe?.getAttribute('sandbox')).toContain('allow-downloads');

    // 无 entry → 默认 index.html
    useAppRuntimeStore.setState({
      apps: [
        {
          appId: 'app-2',
          title: 'Default Entry',
          html: '',
          filePath: '.CodePapr/apps/app-2/index.html',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      openedAppId: 'app-2',
    });
    await flush();

    const iframe2 = container.querySelector('iframe');
    expect(iframe2?.getAttribute('src')).toBe('codepapr-app://app-2/index.html');
  });

  it('#16 shows a load-failed error when onLoad fires but the SDK ready handshake never arrives', async () => {
    useAppRuntimeStore.setState({
      apps: [
        {
          appId: 'app-1',
          title: 'Test App',
          html: '<html></html>',
          filePath: '.CodePapr/apps/app-1/index.html',
          createdAt: 1,
          updatedAt: 2,
        },
      ],
      openedAppId: 'app-1',
    });

    await act(async () => {
      root.render(<AppModal lang="en" />);
    });

    const iframe = container.querySelector('iframe');
    expect(iframe).toBeTruthy();

    // 协议层错误页（404/403）同样触发 onLoad：模拟"有响应但无 SDK 握手"。
    await act(async () => {
      iframe?.dispatchEvent(new Event('load'));
      await new Promise((resolve) => setTimeout(resolve, 3_000));
    });

    expect(container.textContent).toContain('failed to initialize');
  });

  it('uses the per-app WebView2 origin for the iframe and bridge on Windows', async () => {
    vi.stubEnv('TAURI_ENV_PLATFORM', 'windows');
    useAppRuntimeStore.setState({
      apps: [{
        appId: 'math-mentor',
        title: 'Math Mentor',
        html: '',
        filePath: '.CodePapr/apps/math-mentor/index.html',
        createdAt: 1,
        updatedAt: 2,
        manifestJson: JSON.stringify({ local: 'none', network: false }),
      }],
      openedAppId: 'math-mentor',
    });

    await act(async () => {
      root.render(<AppModal lang="en" />);
    });

    const origin = 'http://codepapr-app.math-mentor.papr.localhost';
    const iframe = container.querySelector('iframe')!;
    const appWindow = iframe.contentWindow!;
    expect(iframe.src).toBe(`${origin}/index.html`);
    const postMessage = vi.spyOn(appWindow, 'postMessage').mockImplementation(() => {});
    act(() => iframe.dispatchEvent(new Event('load')));
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'papr://theme' }), origin);
    postMessage.mockClear();

    const request = (origin: string, source: Window) => new MessageEvent('message', {
      data: { __papr: true, type: 'papr://db.get', reqId: 'db-1', payload: { key: 'test' } },
      origin,
      source,
    });
    await act(async () => {
      window.dispatchEvent(request('http://codepapr-app.other.papr.localhost', appWindow));
      window.dispatchEvent(request(origin, window));
    });
    expect(postMessage).not.toHaveBeenCalled();

    await act(async () => {
      window.dispatchEvent(request(origin, appWindow));
    });
    expect(invokeMock).toHaveBeenCalledWith('papr_storage_get', { appId: 'math-mentor', key: 'test' });
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ reqId: 'db-1' }), origin);
  });

  it('#16 clears the load detection when the SDK ready handshake arrives', async () => {
    useAppRuntimeStore.setState({
      apps: [
        {
          appId: 'app-1',
          title: 'Test App',
          html: '<html></html>',
          filePath: '.CodePapr/apps/app-1/index.html',
          createdAt: 1,
          updatedAt: 2,
        },
      ],
      openedAppId: 'app-1',
    });

    await act(async () => {
      root.render(<AppModal lang="en" />);
    });

    const iframe = container.querySelector('iframe');
    expect(iframe).toBeTruthy();

    await act(async () => {
      // 真实页面：SDK（head 内同步脚本）先于 onLoad 发握手。
      dispatchReadyHandshake(iframe);
      iframe?.dispatchEvent(new Event('load'));
      await new Promise((resolve) => setTimeout(resolve, 3_000));
    });

    expect(container.textContent).not.toContain('failed to initialize');
  });

  it('setAppStopped 不关闭已打开的窗口，并提示后端已停止', async () => {
    useAppRuntimeStore.setState({
      apps: [
        {
          appId: 'app-1',
          title: 'Test App',
          html: '<html></html>',
          filePath: '.CodePapr/apps/app-1/index.html',
          createdAt: 1,
          updatedAt: 2,
          command: 'node',
          args: ['server.js'],
          port: 3456,
          pid: 99,
          url: 'http://localhost:3456/',
        },
      ],
      openedAppId: 'app-1',
    });

    await act(async () => {
      root.render(<AppModal lang="en" />);
    });
    expect(container.textContent).not.toContain('Backend stopped');

    act(() => {
      useAppRuntimeStore.getState().setAppStopped('app-1');
    });
    await flush();

    expect(useAppRuntimeStore.getState().openedAppId).toBe('app-1');
    expect(container.querySelector('iframe')).toBeTruthy();
    expect(container.textContent).toContain('Backend stopped');
    expect(container.textContent).toContain('Restart');
  });

  it('切到另一应用时不继承旧的重启进度或延迟错误', async () => {
    const apps = ['app-1', 'app-2'].map((appId) => ({
      appId, title: appId, createdAt: 1, updatedAt: 2, command: 'node', port: 3456,
      manifestJson: JSON.stringify({ local: 'read', network: false }), html: '', filePath: 'index.html',
    }));
    let fail!: (reason: Error) => void;
    const pending = new Promise((_, reject) => { fail = reject; });
    invokeMock.mockImplementation(async (cmd: string) => cmd === 'install_app_npm_deps' ? pending : null);
    useAppRuntimeStore.setState({ apps, openedAppId: 'app-1' });
    await act(async () => { root.render(<AppModal lang="en" />); });
    const restart = Array.from(container.querySelectorAll('button')).find((button) => button.textContent?.includes('Restart'));
    await act(async () => { restart?.click(); });
    expect(invokeMock).toHaveBeenCalledWith('install_app_npm_deps', expect.objectContaining({ appId: 'app-1' }));
    act(() => { useAppRuntimeStore.getState().openAppModal('app-2'); });
    const next = container.textContent;
    await act(async () => { fail(new Error('old app failed')); });
    expect(next).toContain('Restart');
    expect(container.textContent).not.toContain('old app failed');
  });

  it('Info 展示两轴访问档，不再展示废弃的 permissions[]', async () => {
    useAppRuntimeStore.setState({
      apps: [
        {
          appId: 'app-1',
          title: 'Test App',
          html: '<html></html>',
          filePath: '.CodePapr/apps/app-1/index.html',
          createdAt: 1,
          updatedAt: 2,
          manifestJson: JSON.stringify({
            local: 'read',
            network: false,
            permissions: ['storage:read', 'http:get'],
            agents: [{ name: 'assistant' }],
          }),
        },
      ],
      openedAppId: 'app-1',
    });

    await act(async () => {
      root.render(<AppModal lang="en" />);
    });

    const info = Array.from(container.querySelectorAll('button')).find((el) => el.textContent?.includes('Info'));
    expect(info).toBeTruthy();
    act(() => {
      info?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(container.textContent).toContain('Local: read');
    expect(container.textContent).toContain('Network: offline');
    expect(container.textContent).toContain('assistant');
    expect(container.textContent).not.toContain('storage:read');
    expect(container.textContent).not.toContain('http:get');
  });

  it('shows iframe console entries forwarded over papr://console', async () => {
    useAppRuntimeStore.setState({
      apps: [
        {
          appId: 'app-1',
          title: 'Test App',
          html: '',
          filePath: '.CodePapr/apps/app-1/index.html',
          createdAt: 1,
          updatedAt: 2,
          manifestJson: JSON.stringify({ local: 'none', network: false }),
        },
      ],
      openedAppId: 'app-1',
    });

    await act(async () => {
      root.render(<AppModal lang="en" />);
    });

    const iframe = container.querySelector('iframe');
    const toggle = Array.from(container.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('Console'),
    );
    expect(toggle).toBeTruthy();
    act(() => {
      toggle?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const event = new MessageEvent('message', {
      data: {
        __papr: true,
        type: 'papr://console',
        payload: { level: 'error', message: 'hello from app', ts: 1 },
      },
    });
    Object.defineProperty(event, 'origin', { value: 'codepapr-app://app-1' });
    Object.defineProperty(event, 'source', { value: iframe?.contentWindow });
    act(() => {
      window.dispatchEvent(event);
    });
    await flush();

    expect(container.textContent).toContain('hello from app');
  });

  it('D-4 early return 之后不再藏 hook：openedApp 异步消失不炸 hook 顺序', async () => {
    useAppRuntimeStore.setState({
      apps: [
        {
          appId: 'app-1',
          title: 'Test App',
          html: '',
          filePath: '.CodePapr/apps/app-1/index.html',
          createdAt: 1,
          updatedAt: 2,
          manifestJson: JSON.stringify({ local: 'read', network: false }),
        },
      ],
      openedAppId: 'app-1',
    });

    await act(async () => {
      root.render(<AppModal lang="en" />);
    });
    expect(container.querySelector('iframe')).toBeTruthy();

    // openedAppId 仍指向 app-1 但列表里已无该 app（异步 close/unmount 竞态窗口）
    act(() => {
      useAppRuntimeStore.setState((state) => ({ ...state, apps: [] }));
    });
    await flush();
    expect(container.querySelector('iframe')).toBeNull();

    // app 重新出现：恢复渲染且 hook 数量一致（旧实现在此处抛 Rendered more hooks）
    act(() => {
      useAppRuntimeStore.setState((state) => ({
        ...state,
        apps: [
          {
            appId: 'app-1',
            title: 'Test App',
            html: '',
            filePath: '.CodePapr/apps/app-1/index.html',
            createdAt: 1,
            updatedAt: 2,
            manifestJson: JSON.stringify({ local: 'read', network: false }),
          },
        ],
      }));
    });
    await flush();
    expect(container.querySelector('iframe')).toBeTruthy();
  });

  it('C-1 热重载换 iframe 文档（updatedAt 变化）时取消旧文档在飞的 agent run', async () => {
    openAgentFixture('none', false);

    const cancelAppAgent = vi.fn();
    const fakeAgent = {
      runAppAgent: vi.fn((_payload: unknown, _stream: unknown, _id: string) => new Promise<never>(() => {})),
      cancelAppAgent,
      destroy: vi.fn(),
    };
    const { ensureAgentForApp, _appAgent } = useAgentStore.getState();
    const ensureSpy = vi.fn(async () => {
      useAgentStore.setState({ _appAgent: fakeAgent as never });
      return fakeAgent as never;
    });
    useAgentStore.setState({ ensureAgentForApp: ensureSpy });

    try {
      await act(async () => {
        root.render(<AppModal lang="en" />);
      });
      const iframe = container.querySelector('iframe');
      expect(iframe).toBeTruthy();

      await act(async () => {
        dispatchAgentRun(iframe);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(ensureSpy).toHaveBeenCalled();
      expect(fakeAgent.runAppAgent).toHaveBeenCalledOnce();
      expect(cancelAppAgent).not.toHaveBeenCalled();

      // 模拟 mtime 轮询触发的热重载：updatedAt 变化 → iframe key 换文档，宿主不卸载。
      act(() => {
        useAppRuntimeStore.getState().reloadApp('app-1');
      });
      await flush();

      const workerId = fakeAgent.runAppAgent.mock.calls[0][2];
      expect(workerId).toBeTruthy();
      expect(workerId).not.toBe('run-1');
      expect(cancelAppAgent).toHaveBeenCalledExactlyOnceWith(workerId);
    } finally {
      useAgentStore.setState({ ensureAgentForApp, _appAgent });
    }
  });

  it('does not start an App Agent at manifest privileges if stored restrictions cannot be read', async () => {
    usePaprPermissionStore.getState().clearAll();
    invokeMock.mockRejectedValue(new Error('database busy'));
    openAgentFixture('write', true);
    const ensure = vi.spyOn(useAgentStore.getState(), 'ensureAgentForApp');
    try {
      await act(async () => { root.render(<AppModal lang="en" />); });
      const iframe = container.querySelector('iframe')!;
      const send = vi.spyOn(iframe.contentWindow!, 'postMessage');
      dispatchAgentRun(iframe);
      await flush();
      expect(send).toHaveBeenCalledWith(expect.objectContaining({
        error: expect.objectContaining({ code: 'PERMISSION_DENIED' }),
      }), 'codepapr-app://app-1');
      expect(usePaprPermissionStore.getState().appSettings).toBeNull();
      expect(ensure).not.toHaveBeenCalled();
    } finally {
      ensure.mockRestore();
    }
  });

  it('runs the first App request with the actual default workspace and its local access', async () => {
    const defaultWorkspace = '/tmp/default-app-workspace';
    openAgentFixture('write', true);
    usePaprPermissionStore.getState().setAppSettings({
      defaultLocal: 'write', defaultNetwork: true,
      appOverrides: { [`${defaultWorkspace}::app-1`]: { local: 'read', network: false } },
    });
    const { ensureAgentForApp, workspacePath, _appAgent } = useAgentStore.getState();
    const runAppAgent = vi.fn(async () => ({}));
    const fakeAgent = { runAppAgent } as never;
    useAgentStore.setState({
      workspacePath: '', _appAgent: null,
      ensureAgentForApp: async () => {
        useAgentStore.setState({ workspacePath: defaultWorkspace, _appAgent: fakeAgent });
        return fakeAgent;
      },
    });
    try {
      await act(async () => root.render(<AppModal lang="en" />));
      await act(async () => dispatchAgentRun(container.querySelector('iframe')));
      expect(runAppAgent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ workspacePath: defaultWorkspace, local: 'read', network: false }),
        expect.any(Function), expect.stringMatching(/^(?!run-1$).+/),
      );
    } finally {
      useAgentStore.setState({ ensureAgentForApp, workspacePath, _appAgent });
    }
  });

  it('never dispatches or cancels an App run whose ready worker was retired before dispatch', async () => {
    openAgentFixture('none', false);
    const { ensureAgentForApp, workspacePath, _appAgent } = useAgentStore.getState();
    const runAppAgent = vi.fn(async () => ({}));
    const cancelAppAgent = vi.fn();
    const oldAgent = { runAppAgent, cancelAppAgent } as never;
    let finishStartup!: () => void;
    const startup = new Promise<never>((resolve) => { finishStartup = () => resolve(oldAgent); });
    const ensure = vi.fn(() => startup);
    useAgentStore.setState({ workspacePath: '/tmp/old-app-workspace', _appAgent: null, ensureAgentForApp: ensure });
    try {
      await act(async () => root.render(<AppModal lang="en" />));
      await act(async () => dispatchAgentRun(container.querySelector('iframe')));
      expect(ensure).toHaveBeenCalledOnce();

      await act(async () => {
        useAgentStore.setState({ _appAgent: oldAgent });
        finishStartup();
        useAgentStore.setState({ workspacePath: '/tmp/new-app-workspace', _appAgent: null });
      });
      expect(runAppAgent).not.toHaveBeenCalled();
      await act(async () => useAppRuntimeStore.getState().reloadApp('app-1'));
      expect(cancelAppAgent).not.toHaveBeenCalled();
    } finally {
      useAgentStore.setState({ ensureAgentForApp, workspacePath, _appAgent });
    }
  });

  it('refreshes project memory per run on the same Worker and drops a confirmed deletion', async () => {
    openAgentFixture('none', false, true);
    const original = useAgentStore.getState();
    const path = '/tmp/app-refresh-memory';
    let contents: string | null = 'Initial project fact.';
    let readFailed = false;
    const runAppAgent = vi.fn(async (_payload: AppAgentPayload) => ({}));
    const worker = { runAppAgent } as never;
    const ensureAgentForApp = vi.fn(async () => worker);
    useAgentStore.setState({ workspacePath: path, _appAgent: worker, ensureAgentForApp });
    invokeMock.mockImplementation(async (command) => {
      if (command !== 'read_memory_file') return null;
      if (readFailed) throw new Error('Temporary read error');
      return contents;
    });
    try {
      await act(async () => root.render(<AppModal lang="en" />));
      const iframe = container.querySelector('iframe');
      await act(async () => dispatchAgentRun(iframe, 'initial'));
      contents = 'Saved project fact.';
      await act(async () => dispatchAgentRun(iframe, 'updated'));
      readFailed = true;
      await act(async () => dispatchAgentRun(iframe, 'failed'));
      readFailed = false;
      contents = null;
      await act(async () => dispatchAgentRun(iframe, 'deleted'));
      readFailed = true;
      await act(async () => dispatchAgentRun(iframe, 'deleted-read-failed'));

      expect(runAppAgent.mock.calls.map(([payload]) => payload.projectMemorySection)).toEqual([
        'Initial project fact.', 'Saved project fact.', 'Saved project fact.', null, null,
      ]);
      expect(useAgentStore.getState()._appAgent).toBe(worker);
      expect(ensureAgentForApp).toHaveBeenCalledTimes(5);
      expect(invokeMock.mock.calls.filter(([command]) => command === 'read_memory_file'))
        .toEqual(Array.from({ length: 5 }, () => ['read_memory_file', { workspacePath: path }]));
    } finally {
      useAgentStore.setState(original);
    }
  });

  it.each(['manifest opt-out', 'minimal', 'roleplay', 'unresolved role'])('skips the project-memory read for %s', async (gate) => {
    openAgentFixture('none', false, gate !== 'manifest opt-out');
    const original = useAgentStore.getState();
    const characters = useCharactersStore.getState();
    const role = { ...createEmptyCharacter(), interactionMode: 'roleplay' as const };
    const hasRole = gate === 'roleplay' || gate === 'unresolved role';
    const runAppAgent = vi.fn(async (_payload: AppAgentPayload) => ({}));
    const worker = { runAppAgent } as never;
    useCharactersStore.setState({ loaded: gate !== 'unresolved role', characters: gate === 'roleplay' ? [role] : [] });
    useAgentStore.setState({
      settings: { ...original.settings, experimentalCharacters: hasRole, agentToolProfile: gate === 'minimal' ? 'minimal' : 'default' },
      workspacePath: '/tmp/app-memory-gates', activeSessionId: 'session', _appAgent: worker,
      sessions: [{ id: 'session', name: '', provider: 'deepseek', model: 'fixture', createdAt: 1, updatedAt: 1,
        activeCharacterId: hasRole ? role.id : null }],
      ensureAgentForApp: async () => worker,
    });
    try {
      await act(async () => root.render(<AppModal lang="en" />));
      await act(async () => dispatchAgentRun(container.querySelector('iframe')));
      expect(runAppAgent).toHaveBeenCalledOnce();
      expect(runAppAgent.mock.calls[0]?.[0].projectMemorySection).toBeNull();
      expect(invokeMock.mock.calls.some(([command]) => command === 'read_memory_file')).toBe(false);
    } finally {
      useAgentStore.setState(original);
      useCharactersStore.setState(characters);
    }
  });

  it.each(['cancel', 'switch workspace', 'reload iframe', 'enter roleplay'])('discards an in-flight project-memory read on %s', async (change) => {
    openAgentFixture('none', false, true);
    const original = useAgentStore.getState();
    const characters = useCharactersStore.getState();
    const runAppAgent = vi.fn(async (_payload: AppAgentPayload) => ({}));
    const cancelAppAgent = vi.fn();
    const worker = { runAppAgent, cancelAppAgent } as never;
    let finishRead!: (value: string) => void;
    const read = vi.fn(() => new Promise<string>((resolve) => { finishRead = resolve; }));
    useAgentStore.setState({ workspacePath: '/tmp/app-memory-pending', _appAgent: worker, ensureAgentForApp: async () => worker });
    invokeMock.mockImplementation((command) => command === 'read_memory_file' ? read() : Promise.resolve(null));
    try {
      await act(async () => root.render(<AppModal lang="en" />));
      const iframe = container.querySelector('iframe')!;
      const post = vi.spyOn(iframe.contentWindow!, 'postMessage').mockImplementation(() => undefined);
      await act(async () => dispatchAgentRun(iframe));
      expect(read).toHaveBeenCalledOnce();
      await act(async () => {
        if (change === 'cancel') {
          dispatchAppMessage(iframe, { type: 'papr://agent.cancel', reqId: 'cancel', payload: { reqId: 'run-1' } });
          expect(post).toHaveBeenCalledWith(expect.objectContaining({ reqId: 'run-1', error: expect.objectContaining({ code: 'CANCELLED' }) }), 'codepapr-app://app-1');
        } else if (change === 'switch workspace') {
          useAgentStore.setState({ workspacePath: '/tmp/app-memory-next', _appAgent: null });
        } else if (change === 'reload iframe') {
          useAppRuntimeStore.getState().reloadApp('app-1');
        } else {
          const role = { ...createEmptyCharacter(), interactionMode: 'roleplay' as const };
          useCharactersStore.setState({ loaded: true, characters: [role] });
          useAgentStore.setState({
            settings: { ...original.settings, experimentalCharacters: true },
            activeSessionId: 'private',
            sessions: [{ id: 'private', name: '', provider: 'deepseek', model: 'fixture', createdAt: 1, updatedAt: 1, activeCharacterId: role.id }],
          });
        }
      });
      await act(async () => finishRead('Late project-memory snapshot.'));
      if (change === 'enter roleplay') {
        expect(runAppAgent).toHaveBeenCalledOnce();
        expect(runAppAgent.mock.calls[0]?.[0].projectMemorySection).toBeNull();
      } else expect(runAppAgent).not.toHaveBeenCalled();
      expect(cancelAppAgent).not.toHaveBeenCalled();
    } finally {
      finishRead?.('Finished');
      useAgentStore.setState(original);
      useCharactersStore.setState(characters);
    }
  });
});
