import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyMinimalToolProfile, DESKTOP_CONTROL_TOOL_NAME, ToolRegistry } from '@codepapr/core';
import type { Settings } from '../store/internals/types';

const { invoke, active, listeners } = vi.hoisted(() => {
  const active = {
    workspacePath: '/workspace', activeSessionId: 'session-a', _currentMode: 'agent', workspaceRevision: 0,
    _stopRequestedSeq: 0, _turnSeq: 0, loadingSessionId: null as string | null,
    _sessionInputState: {} as Record<string, { mode: string }>, settings: { agentToolProfile: 'default', model: 'fixture' },
  };
  return { active, listeners: new Set<(state: typeof active) => void>(),
    invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>() };
});
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('../store/agentStore', () => ({
  useAgentStore: { getState: () => ({ ...active }), subscribe: (listener: (state: typeof active) => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  } },
  getWorkspaceSelectionRevision: () => active.workspaceRevision,
}));

import { clearDesktopControlLease, desktopModelScope, getDesktopControlLease, setDesktopControlLease } from './desktopTools';
import { registerWorkspaceTools, type RegisterWorkspaceToolsOptions } from './workspaceTools';

const WORKSPACE = '/workspace';
const SESSION = 'session-a';
const LEASE = 'native-grant-secret';
const TARGET = { id: 'private-window-id', title: 'Draft notes', app: 'Notepad.exe' };
const GRANT = { leaseId: LEASE, title: TARGET.title, app: TARGET.app, durationMs: 60_000 };
const FRAME = {
  observationId: 'frame-a', width: 100, height: 80, title: 'Fixture', app: 'Editor', imageBase64: 'AAAA',
};
const INSPECTION = {
  observationId: 'controls-a',
  title: 'Fixture',
  app: 'Editor',
  controls: [
    { id: 1, name: 'Run checks', role: 'button', focused: false, actions: ['press'], token: 'native-only' },
    { id: 2, name: 'Search', role: 'text field', focused: true, actions: ['focus'] },
  ],
};

function createRegistry(options: RegisterWorkspaceToolsOptions = {}): ToolRegistry {
  const registry = new ToolRegistry();
  registerWorkspaceTools(registry, WORKSPACE, undefined, undefined, {
    mode: 'agent', multimodalEnabled: true, sessionId: SESSION, ...options,
  });
  return registry;
}

function updateActive(patch: Partial<typeof active>): void {
  Object.assign(active, patch);
  for (const listener of listeners) listener({ ...active });
}

function requestAccess(registry = createRegistry(), signal?: AbortSignal, window = 'Notepad') {
  return registry.execute(DESKTOP_CONTROL_TOOL_NAME, { action: 'request_access', window }, { signal });
}

describe('desktop computer_use', () => {
  beforeEach(() => {
    active.workspacePath = WORKSPACE;
    active.activeSessionId = SESSION;
    active._currentMode = 'agent';
    active._sessionInputState = {};
    active.workspaceRevision = 0;
    active._stopRequestedSeq = 0;
    active._turnSeq = 0;
    active.loadingSessionId = null;
    active.settings.agentToolProfile = 'default';
    active.settings.model = 'fixture';
    setDesktopControlLease(null);
    invoke.mockReset().mockImplementation(async (command) => (
      command === 'desktop_observe' ? FRAME : command === 'desktop_inspect' ? INSPECTION
        : command === 'desktop_list' ? [TARGET] : command === 'desktop_begin_grant' ? LEASE
          : command === 'desktop_grant' ? GRANT : undefined
    ));
  });

  afterEach(() => setDesktopControlLease(null));

  it('requests native confirmation for the unique app and releases without showing identifiers', async () => {
    const registry = createRegistry({ multimodalEnabled: false });
    await expect(requestAccess(registry)).resolves.toEqual({ granted: true, title: TARGET.title, app: TARGET.app });
    expect(invoke.mock.calls).toEqual([
      ['desktop_list'], ['desktop_begin_grant', { windowId: TARGET.id }],
      ['desktop_grant', { requestId: LEASE, lang: 'zh-CN' }],
    ]);
    await expect(registry.execute(DESKTOP_CONTROL_TOOL_NAME, { action: 'inspect' })).resolves.toMatchObject({ controls: expect.any(Array) });
    await expect(registry.execute(DESKTOP_CONTROL_TOOL_NAME, { action: 'release' })).resolves.toEqual({ released: true });
    expect(invoke).toHaveBeenLastCalledWith('desktop_revoke', { leaseId: LEASE });
    expect(getDesktopControlLease()).toBeNull();
  });

  it('requires a unique target without disclosing the window list and respects denial', async () => {
    invoke.mockResolvedValueOnce([TARGET, { ...TARGET, id: 'other', title: 'Other Draft' }]);
    await expect(requestAccess()).rejects.toThrow('Ask the user for the exact window title');
    expect(invoke).toHaveBeenCalledExactlyOnceWith('desktop_list');
    invoke.mockResolvedValueOnce([TARGET]).mockResolvedValueOnce(LEASE).mockResolvedValueOnce(null);
    await expect(requestAccess(createRegistry(), undefined, TARGET.title)).resolves.toEqual({ granted: false });
    expect(getDesktopControlLease()).toBeNull();
  });

  it('revokes approval if the native reply names a different window', async () => {
    invoke.mockResolvedValueOnce([TARGET]).mockResolvedValueOnce(LEASE)
      .mockResolvedValueOnce({ ...GRANT, title: 'A changed document' });

    await expect(requestAccess()).rejects.toThrow('did not match the requested window');

    expect(invoke).toHaveBeenLastCalledWith('desktop_revoke', { leaseId: LEASE });
    expect(getDesktopControlLease()).toBeNull();
  });

  it('revokes the native request immediately on AbortSignal and ignores a late grant', async () => {
    const controller = new AbortController();
    let approve!: (grant: typeof GRANT) => void;
    invoke.mockResolvedValueOnce([TARGET]).mockResolvedValueOnce(LEASE).mockImplementationOnce(() =>
      new Promise((resolve) => { approve = resolve; }));
    const result = expect(requestAccess(createRegistry(), controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
    controller.abort();
    await result;
    expect(invoke).toHaveBeenLastCalledWith('desktop_revoke', { leaseId: LEASE });
    approve(GRANT);
    await Promise.resolve();
    expect(getDesktopControlLease()).toBeNull();
  });

  it('revokes a late begin token without displaying a prompt after switching chats and back', async () => {
    let completeBegin!: (token: string) => void;
    invoke.mockResolvedValueOnce([TARGET]).mockImplementationOnce(() => new Promise((resolve) => { completeBegin = resolve; }));
    const result = expect(requestAccess()).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    updateActive({ activeSessionId: 'other' });
    updateActive({ activeSessionId: SESSION });
    await result;
    completeBegin(LEASE);
    await vi.waitFor(() => expect(invoke).toHaveBeenLastCalledWith('desktop_revoke', { leaseId: LEASE }));
    expect(invoke.mock.calls.map(([command]) => command)).not.toContain('desktop_grant');
  });

  it('revokes an approved token when an in-flight inspection is cancelled', async () => {
    const registry = createRegistry();
    await requestAccess(registry);
    const controller = new AbortController();
    let inspect!: (inspection: typeof INSPECTION) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { inspect = resolve; }));
    const result = expect(registry.execute(DESKTOP_CONTROL_TOOL_NAME, { action: 'inspect' }, { signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(invoke).toHaveBeenLastCalledWith('desktop_inspect', { leaseId: LEASE }));
    controller.abort();
    expect(invoke).toHaveBeenLastCalledWith('desktop_revoke', { leaseId: LEASE });
    inspect(INSPECTION);
    await result;
    expect(getDesktopControlLease()).toBeNull();
  });

  it.each([
    { activeSessionId: 'other' }, { workspaceRevision: 1 }, { _currentMode: 'ask' }, { _stopRequestedSeq: 1 },
    { _turnSeq: 1 }, { loadingSessionId: null }, { settings: { agentToolProfile: 'default', model: 'new-model' } },
  ])('revokes an approved token when its owner changes: %o', async (patch) => {
    active.loadingSessionId = SESSION;
    await requestAccess();
    updateActive(patch);
    expect(getDesktopControlLease()).toBeNull();
    expect(invoke).toHaveBeenLastCalledWith('desktop_revoke', { leaseId: LEASE });
  });

  it('rejects a stale workspace generation, model route, and persisted mode before native access', async () => {
    const run = () => createRegistry().execute(DESKTOP_CONTROL_TOOL_NAME, { action: 'inspect' });
    setDesktopControlLease(LEASE, WORKSPACE, SESSION, {
      workspaceRevision: 0, modelScope: desktopModelScope(active.settings as Settings),
    });
    active.workspaceRevision = 1;
    await expect(run()).rejects.toThrow('active conversation');
    active.workspaceRevision = 0;
    active.settings.model = 'other-model';
    await expect(run()).rejects.toThrow('active conversation');
    active.settings.model = 'fixture';
    active._sessionInputState[SESSION] = { mode: 'ask' };
    await expect(run()).rejects.toThrow('active conversation');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('clears only the exact locally owned lease', () => {
    setDesktopControlLease(LEASE, WORKSPACE, SESSION);
    clearDesktopControlLease('previous-fixture-token');
    expect(getDesktopControlLease(WORKSPACE, SESSION)).toBe(LEASE);
    clearDesktopControlLease(LEASE);
    expect(getDesktopControlLease(WORKSPACE, SESSION)).toBeNull();
  });

  it('is registered for the normal desktop Agent with or without a vision path', () => {
    const registry = createRegistry();
    expect(registry.getLlmTools()).toContainEqual(expect.objectContaining({ name: DESKTOP_CONTROL_TOOL_NAME }));
    expect(registry.hasHandler(DESKTOP_CONTROL_TOOL_NAME)).toBe(true);
    for (const options of [
      { mode: 'ask' }, { mode: 'plan' }, { mode: 'app' }, { sessionId: undefined },
    ] satisfies RegisterWorkspaceToolsOptions[]) {
      expect(createRegistry(options).hasHandler(DESKTOP_CONTROL_TOOL_NAME)).toBe(false);
    }
    expect(createRegistry({ multimodalEnabled: false }).hasHandler(DESKTOP_CONTROL_TOOL_NAME)).toBe(true);
    applyMinimalToolProfile(registry, 'minimal');
    expect(registry.hasHandler(DESKTOP_CONTROL_TOOL_NAME)).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('requires a scoped grant and the active Agent, and rejects App callers', async () => {
    const run = () => createRegistry().execute(DESKTOP_CONTROL_TOOL_NAME, { action: 'observe' });
    await expect(run()).rejects.toThrow('with request_access');
    setDesktopControlLease(LEASE);
    expect(getDesktopControlLease()).toBeNull();
    setDesktopControlLease(LEASE, '/other-workspace', SESSION);
    await expect(run()).rejects.toThrow('with request_access');
    setDesktopControlLease(LEASE, WORKSPACE, 'session-b');
    await expect(run()).rejects.toThrow('with request_access');

    setDesktopControlLease(LEASE, WORKSPACE, SESSION);
    expect(getDesktopControlLease(WORKSPACE, SESSION)).toBe(LEASE);
    active.activeSessionId = 'session-b';
    await expect(run()).rejects.toThrow('active conversation');
    active.activeSessionId = SESSION;
    active.workspacePath = '/other-workspace';
    await expect(run()).rejects.toThrow('active conversation');
    active.workspacePath = WORKSPACE;
    active._currentMode = 'ask';
    await expect(run()).rejects.toThrow('active conversation');
    active._currentMode = 'agent';
    active.settings.agentToolProfile = 'minimal';
    await expect(run()).rejects.toThrow('active conversation');
    active.settings.agentToolProfile = 'default';
    await expect(createRegistry().execute(DESKTOP_CONTROL_TOOL_NAME, { action: 'observe' }, {
      appAccess: { workspaceWrite: true, network: true },
    })).rejects.toThrow('main desktop Agent');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('returns an in-memory PNG and exposes neither the grant nor raw bridge properties', async () => {
    setDesktopControlLease(LEASE, WORKSPACE, SESSION);
    const result = await createRegistry().execute(DESKTOP_CONTROL_TOOL_NAME, { action: 'observe' });
    expect(invoke).toHaveBeenCalledExactlyOnceWith('desktop_observe', { leaseId: LEASE });
    expect(result).toEqual({
      observationId: FRAME.observationId, width: FRAME.width, height: FRAME.height, title: FRAME.title, app: FRAME.app,
      __images: [{ mediaType: 'image/png', data: FRAME.imageBase64 }],
    });
  });

  it('inspects and presses a named control without a vision model, with one action per inspection', async () => {
    setDesktopControlLease(LEASE, WORKSPACE, SESSION);
    const registry = createRegistry({ multimodalEnabled: false });
    await expect(registry.execute(DESKTOP_CONTROL_TOOL_NAME, { action: 'observe' })).rejects.toThrow('cannot view screenshots');
    const result = await registry.execute(DESKTOP_CONTROL_TOOL_NAME, { action: 'inspect' });
    expect(invoke).toHaveBeenCalledExactlyOnceWith('desktop_inspect', { leaseId: LEASE });
    expect(result).toEqual({
      observationId: INSPECTION.observationId, title: 'Fixture', app: 'Editor',
      controls: [
        { id: 1, name: 'Run checks', role: 'button', focused: false, actions: ['press'] },
        { id: 2, name: 'Search', role: 'text field', focused: true, actions: ['focus'] },
      ],
    });
    const action = { action: 'press', observationId: INSPECTION.observationId, controlId: 1 };
    await expect(registry.execute(DESKTOP_CONTROL_TOOL_NAME, { ...action, controlId: 2 })).rejects.toThrow('not available');
    await expect(registry.execute(DESKTOP_CONTROL_TOOL_NAME, action)).resolves.toEqual({ acted: true, next: 'inspect' });
    expect(invoke).toHaveBeenLastCalledWith('desktop_control', { ...action, leaseId: LEASE });
    await expect(registry.execute(DESKTOP_CONTROL_TOOL_NAME, action)).rejects.toThrow('Observe the window again');
  });

  it('requires the matching observation type and can type after a fresh control inspection', async () => {
    setDesktopControlLease(LEASE, WORKSPACE, SESSION);
    const registry = createRegistry();
    await registry.execute(DESKTOP_CONTROL_TOOL_NAME, { action: 'observe' });
    await expect(registry.execute(DESKTOP_CONTROL_TOOL_NAME, {
      action: 'focus', observationId: FRAME.observationId, controlId: 2,
    })).rejects.toThrow('Inspect the window before operating a control');
    await registry.execute(DESKTOP_CONTROL_TOOL_NAME, { action: 'inspect' });
    await expect(registry.execute(DESKTOP_CONTROL_TOOL_NAME, {
      action: 'click', observationId: INSPECTION.observationId, x: 4, y: 5,
    })).rejects.toThrow('Take a screenshot');
    await expect(registry.execute(DESKTOP_CONTROL_TOOL_NAME, {
      action: 'type', observationId: INSPECTION.observationId, text: 'notes',
    })).resolves.toEqual({ acted: true, next: 'inspect' });
    expect(invoke).toHaveBeenLastCalledWith('desktop_act', {
      leaseId: LEASE, observationId: INSPECTION.observationId, input: { kind: 'type', text: 'notes' },
    });
  });

  it.each([
    { kind: 'click', x: 19, y: 12 },
    { kind: 'scroll', x: 19, y: 12, lines: -3 },
    { kind: 'type', text: ' keep whitespace ' },
    { kind: 'key', key: 'Enter' },
  ])('consumes the latest observation when sending one $kind action', async ({ kind, ...args }) => {
    setDesktopControlLease(LEASE, WORKSPACE, SESSION);
    const registry = createRegistry();
    const action = { action: kind, observationId: FRAME.observationId, ...args };
    await expect(registry.execute(DESKTOP_CONTROL_TOOL_NAME, action)).rejects.toThrow('Observe the window again');
    await registry.execute(DESKTOP_CONTROL_TOOL_NAME, { action: 'observe' });
    await expect(registry.execute(DESKTOP_CONTROL_TOOL_NAME, { ...action, observationId: 'older-frame' }))
      .rejects.toThrow('Observe the window again');
    await expect(registry.execute(DESKTOP_CONTROL_TOOL_NAME, action)).resolves.toEqual({ acted: true, next: 'observe' });
    expect(invoke).toHaveBeenLastCalledWith('desktop_act', {
      leaseId: LEASE, observationId: FRAME.observationId, input: { kind, ...args },
    });
    await expect(registry.execute(DESKTOP_CONTROL_TOOL_NAME, action)).rejects.toThrow('Observe the window again');
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('validates click bounds and redacts the native grant even after an action fails', async () => {
    setDesktopControlLease(LEASE, WORKSPACE, SESSION);
    const registry = createRegistry();
    const action = { action: 'click', observationId: FRAME.observationId, x: 20, y: 30 };
    await registry.execute(DESKTOP_CONTROL_TOOL_NAME, { action: 'observe' });
    await expect(registry.execute(DESKTOP_CONTROL_TOOL_NAME, { ...action, x: FRAME.width }))
      .rejects.toThrow('x must be a pixel inside');
    expect(invoke).toHaveBeenCalledTimes(1);
    invoke.mockRejectedValueOnce(new Error(`Native grant ${LEASE} expired`));
    await expect(registry.execute(DESKTOP_CONTROL_TOOL_NAME, action)).rejects.toThrow('Native grant [desktop grant] expired');
    await expect(registry.execute(DESKTOP_CONTROL_TOOL_NAME, action)).rejects.toThrow('Observe the window again');
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('drops screenshots returned after local release and stops an aborted call before native access', async () => {
    setDesktopControlLease(LEASE, WORKSPACE, SESSION);
    const registry = createRegistry();
    let finishCapture!: (observation: typeof FRAME) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { finishCapture = resolve; }));
    const capture = registry.execute(DESKTOP_CONTROL_TOOL_NAME, { action: 'observe' });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    setDesktopControlLease(null);
    finishCapture(FRAME);
    await expect(capture).rejects.toThrow('Desktop control ended');

    const controller = new AbortController();
    controller.abort();
    await expect(registry.execute(DESKTOP_CONTROL_TOOL_NAME, { action: 'observe' }, { signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
