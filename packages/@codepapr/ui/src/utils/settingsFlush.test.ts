// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Settings } from '../store/agentStore';
import type { AgentState, SessionInputState } from '../store/internals/types';
import { ProjectSaveBaseline } from '../store/internals/projectSaveBaseline';
import { normalizeSettings } from '../store/internals/settingsNormalizer';

const { listenMock, emitMock, flushAppSettingsSavesMock, queueAppSettingsSaveMock, flushCharactersStateMock, flushActivity, drainProjects, flushConversation } =
  vi.hoisted(() => ({
    listenMock: vi.fn(),
    emitMock: vi.fn(),
    flushActivity: vi.fn(),
    drainProjects: vi.fn(),
    flushConversation: vi.fn(),
    flushAppSettingsSavesMock: vi.fn(),
    queueAppSettingsSaveMock: vi.fn(),
    flushCharactersStateMock: vi.fn(),
  }));

let listenerCallback: ((request?: number) => void) | null = null;
const awaitingHistory = vi.hoisted(() => vi.fn(() => false));
const subscribe = vi.hoisted(() => vi.fn((_listener: (state: typeof storeState) => void) => () => {}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: listenMock,
  emit: emitMock,
}));

vi.mock('../store/characterActivityStore', () => ({ flushCharacterActivity: flushActivity }));
vi.mock('../store/internals/sendMessage', () => ({ isTurnAwaitingHistory: awaitingHistory }));
const { saveMeta, retryMeta } = vi.hoisted(() => ({ saveMeta: vi.fn(), retryMeta: vi.fn() }));
vi.mock('./projectStorage', () => ({
  waitForAllProjectStateSaves: drainProjects,
  saveProjectMeta: saveMeta,
  retryProjectMeta: retryMeta,
  enqueueProjectStateSave: (_path: string, writer: () => Promise<void>) => writer(),
}));

vi.mock('./appSettingsStorage', () => ({
  saveAppSettings: vi.fn(async () => undefined),
  queueAppSettingsSave: queueAppSettingsSaveMock,
  flushAppSettingsSaves: flushAppSettingsSavesMock,
}));

vi.mock('../store/agentStore', () => ({
  flushPendingConversationState: flushConversation,
  useAgentStore: {
    getState: () => storeState,
    subscribe,
  },
}));

vi.mock('../store/charactersStore', () => ({
  flushCharactersState: flushCharactersStateMock,
}));

let storeState: Pick<AgentState, '_sessionInputState' | 'queuedMessages'> & {
  workspacePath?: string;
  _restoringConversation?: boolean;
  _saveBaseline: ProjectSaveBaseline; settingsLoaded: boolean; _settingsPersistable: boolean; settings: Settings;
  setQueuePaused: (id: string, paused: boolean) => void;
};
let registerSettingsFlushListener: () => void;

describe('registerSettingsFlushListener', () => {
  beforeEach(async () => {
    // 模块级 registered 标记是单例，需重置模块让每个测试从零注册。
    vi.resetModules();
    ({ registerSettingsFlushListener } = await import('./settingsFlush'));

    listenerCallback = null;
    listenMock.mockClear();
    emitMock.mockResolvedValue(undefined);
    flushActivity.mockResolvedValue(undefined);
    drainProjects.mockResolvedValue(undefined);
    flushConversation.mockResolvedValue(undefined);
    flushAppSettingsSavesMock.mockClear();
    queueAppSettingsSaveMock.mockClear();
    flushCharactersStateMock.mockClear();
    flushAppSettingsSavesMock.mockResolvedValue(true);
    queueAppSettingsSaveMock.mockImplementation(async () => undefined);
    flushCharactersStateMock.mockImplementation(async () => undefined);
    storeState = {
      _sessionInputState: {}, queuedMessages: {}, setQueuePaused: vi.fn(),
      _saveBaseline: new ProjectSaveBaseline(),
      settingsLoaded: true,
      _settingsPersistable: true,
      settings: normalizeSettings({ lang: 'en' }),
    };
    listenMock.mockImplementation(async (event: string, cb: (event: { payload: number }) => void) => {
      if (event === 'codepapr:flush-settings') {
        listenerCallback = (request = 23) => cb({ payload: request });
      }
      return () => undefined;
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  async function triggerFlush(request?: number): Promise<void> {
    listenerCallback!(request);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  it('waits for restore to finish its writes and consume /undo before acknowledging quit', async () => {
    storeState._restoringConversation = true;
    storeState._sessionInputState['s'] = { mode: 'agent', draft: '/undo', images: [], files: [] };
    const unsubscribe = vi.fn();
    subscribe.mockReturnValueOnce(unsubscribe);
    registerSettingsFlushListener();
    await triggerFlush();
    expect(emitMock).not.toHaveBeenCalled();
    expect(flushConversation).not.toHaveBeenCalled();
    storeState._restoringConversation = false;
    subscribe.mock.calls.at(-1)![0](storeState);
    await Promise.resolve();
    storeState._sessionInputState = {};
    await vi.waitFor(() => expect(emitMock).toHaveBeenCalledWith('codepapr:flush-complete', {
      request: 23, lang: 'en', ok: true,
    }));
    expect(flushConversation).toHaveBeenCalledOnce();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('reports a stalled file restore as retryable and releases its listener', async () => {
    vi.useFakeTimers();
    try {
      storeState._restoringConversation = true;
      const unsubscribe = vi.fn();
      subscribe.mockReturnValueOnce(unsubscribe);
      registerSettingsFlushListener();
      listenerCallback!();
      await vi.advanceTimersByTimeAsync(4500);
      expect(emitMock).toHaveBeenCalledWith('codepapr:flush-complete', { request: 23, lang: 'en', ok: false });
      expect(unsubscribe).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('registers the flush listener only once', () => {
    registerSettingsFlushListener();
    registerSettingsFlushListener();
    expect(listenMock).toHaveBeenCalledTimes(1);
    expect(listenMock).toHaveBeenCalledWith('codepapr:flush-settings', expect.any(Function));
  });

  it('does not write untouched settings over a newer configuration on exit', async () => {
    registerSettingsFlushListener();
    await triggerFlush();

    expect(flushAppSettingsSavesMock).toHaveBeenCalledTimes(1);
    expect(queueAppSettingsSaveMock).not.toHaveBeenCalled();
    expect(emitMock).toHaveBeenCalledWith('codepapr:flush-complete', { request: 23, lang: 'en', ok: true });
  });

  it('does not acknowledge quit when a failed field is rejected again by an old host', async () => {
    const path = '/ws/pending';
    storeState.workspacePath = path;
    const baseline = storeState._saveBaseline;
    saveMeta.mockRejectedValueOnce(new Error('busy')).mockRejectedValueOnce(new Error('busy'));
    await expect(baseline.saveMetadata(path, 'session_todo_lists', {})).rejects.toThrow('busy');
    await expect(baseline.saveMetadata(path, 'conversation_stats', { rounds: 1 })).rejects.toThrow('busy');
    retryMeta.mockRejectedValueOnce(new Error('missing required value')).mockResolvedValue(undefined);
    registerSettingsFlushListener();
    await triggerFlush(11);
    expect(retryMeta.mock.calls).toEqual([
      [path, 'session_todo_lists', '{}', null],
      [path, 'conversation_stats', '{"rounds":1}', null],
    ]);
    expect(emitMock).toHaveBeenLastCalledWith('codepapr:flush-complete', { request: 11, lang: 'en', ok: false });
    await triggerFlush(12);
    expect(retryMeta).toHaveBeenCalledTimes(3);
    expect(retryMeta).toHaveBeenLastCalledWith(path, 'session_todo_lists', '{}', null);
    expect(saveMeta).toHaveBeenCalledTimes(2);
    expect(emitMock).toHaveBeenLastCalledWith('codepapr:flush-complete', { request: 12, lang: 'en', ok: true });
  });

  it('uses only the current open project after old queued writes settle', async () => {
    const previous = storeState._saveBaseline;
    storeState.workspacePath = '/ws/old';
    saveMeta.mockRejectedValueOnce(new Error('busy'));
    await expect(previous.saveMetadata('/ws/old', 'skill_enabled_by_id', {})).rejects.toThrow('busy');
    drainProjects.mockImplementationOnce(async () => {
      storeState = { ...storeState, workspacePath: '/ws/new', _saveBaseline: new ProjectSaveBaseline() };
    });
    registerSettingsFlushListener();
    await triggerFlush(7);
    expect(retryMeta).not.toHaveBeenCalled();
    expect(emitMock).toHaveBeenLastCalledWith('codepapr:flush-complete', { request: 7, lang: 'en', ok: true });
  });

  it('checks shared editor drafts lazily until the final panel closes, without saving the draft', async () => {
    const { useUnsavedDraft } = await import('../hooks/useUnsavedDraft');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const root = createRoot(document.createElement('div'));
    const dirty = vi.fn(() => true);
    function Editor() {
      useUnsavedDraft(dirty);
      return null;
    }
    const render = (first: boolean) => act(async () => root.render(createElement(StrictMode, null,
      first && createElement(Editor, { key: 'outer' }), createElement(Editor, { key: 'inner' }))));
    registerSettingsFlushListener();
    try {
      await render(true);
      await render(false);
      expect(dirty).not.toHaveBeenCalled();
      await triggerFlush();
      expect(emitMock).toHaveBeenLastCalledWith('codepapr:flush-complete', { request: 23, lang: 'en', ok: false, unsent: true });
      drainProjects.mockImplementationOnce(async () => { dirty.mockReturnValue(false); });
      await triggerFlush();
      expect(emitMock).toHaveBeenLastCalledWith('codepapr:flush-complete', { request: 23, lang: 'en', ok: true });
      expect(queueAppSettingsSaveMock).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
    dirty.mockReturnValue(true);
    await triggerFlush();
    expect(emitMock).toHaveBeenLastCalledWith('codepapr:flush-complete', { request: 23, lang: 'en', ok: true });
  });

  it('reports a session write conflict that appeared while draining without sending any conversation data', async () => {
    drainProjects.mockImplementationOnce(async () => {
      storeState._saveBaseline.writes.reject('private session', 'session-history-conflict');
    });
    registerSettingsFlushListener();
    await triggerFlush();
    expect(emitMock).toHaveBeenCalledWith('codepapr:flush-complete', { request: 23, lang: 'en', ok: false });
    storeState._saveBaseline.writes.accept('private session');
    await triggerFlush();
    expect(emitMock).toHaveBeenLastCalledWith('codepapr:flush-complete', { request: 23, lang: 'en', ok: true });
  });

  const empty: SessionInputState = { draft: '', files: [], images: [], mode: 'plan' };
  it.each<[string, Partial<SessionInputState>]>([
    ['', { draft: 'Private draft in an empty workspace' }],
    ['background-session', { files: [{ id: '1', name: 'private', content: 'data', size: 4 }] }],
    ['other', { images: [{ id: '1', data: 'eA==', mediaType: 'image/png', dataUri: 'data:image/png;base64,eA==' }] }],
    ['after-reset', { unsent: [{ ...empty, draft: 'Message to recover' }] }],
    ['plan', { questionDraft: { messageId: 'id', choices: { 0: { indices: [1], text: '' } } } }],
  ])('protects unsent input for "%s" without serializing or clearing it', async (session, input) => {
    const value = { ...empty, ...input };
    storeState._sessionInputState[session] = value;
    registerSettingsFlushListener();
    await triggerFlush();
    expect(emitMock).toHaveBeenCalledWith('codepapr:flush-complete', { request: 23, lang: 'en', ok: false, unsent: true });
    expect(storeState._sessionInputState[session]).toBe(value);
    expect(queueAppSettingsSaveMock).not.toHaveBeenCalled();
    storeState._sessionInputState[session] = empty;
    await triggerFlush();
    expect(emitMock).toHaveBeenLastCalledWith('codepapr:flush-complete', { request: 23, lang: 'en', ok: true });
  });

  it('checks paused queues after pending saves settle and keeps genuine save errors retryable', async () => {
    drainProjects.mockImplementationOnce(async () => {
      storeState.queuedMessages.a = [{
        id: 'next', sessionId: 'a', displayText: 'private', taskText: 'private', createdAt: 1, mode: 'ask', paused: true,
      }];
    });
    registerSettingsFlushListener();
    await triggerFlush();
    expect(emitMock).toHaveBeenLastCalledWith('codepapr:flush-complete', { request: 23, lang: 'en', ok: false, unsent: true });
    storeState._saveBaseline.writes.reject('s', 'session-history-conflict');
    await triggerFlush();
    expect(emitMock).toHaveBeenLastCalledWith('codepapr:flush-complete', { request: 23, lang: 'en', ok: false });
    storeState._saveBaseline.writes.accept('s');
    storeState.queuedMessages.a = [];
    await triggerFlush();
    expect(emitMock).toHaveBeenLastCalledWith('codepapr:flush-complete', { request: 23, lang: 'en', ok: true });
  });

  it('pauses automatic delivery before a close can race the previous turn, except for a status probe', async () => {
    const item = { id: '1', sessionId: 'active', taskText: 'note', displayText: 'note', mode: 'ask' as const, createdAt: 1 };
    storeState.queuedMessages = {
      active: [item], empty: [], paused: [{ ...item, id: '2', sessionId: 'paused', paused: true }],
    };
    registerSettingsFlushListener();
    await triggerFlush(0);
    expect(storeState.setQueuePaused).not.toHaveBeenCalled();
    expect(emitMock).toHaveBeenCalledWith('codepapr:flush-complete', { request: 0, lang: 'en', ok: false, unsent: true });
    const closing = triggerFlush();
    expect(storeState.setQueuePaused).toHaveBeenCalledExactlyOnceWith('active', true);
    await closing;
    expect(emitMock).toHaveBeenLastCalledWith('codepapr:flush-complete', { request: 23, lang: 'en', ok: false, unsent: true });
  });

  it('protects a submitted draft until it has an entry in conversation history', async () => {
    registerSettingsFlushListener();
    awaitingHistory.mockReturnValueOnce(true);
    await triggerFlush();
    expect(emitMock).toHaveBeenLastCalledWith('codepapr:flush-complete', { request: 23, lang: 'en', ok: false, unsent: true });
    await triggerFlush();
    expect(emitMock).toHaveBeenLastCalledWith('codepapr:flush-complete', { request: 23, lang: 'en', ok: true });
  });

  it('protects a pending attachment before it reaches the composer', async () => {
    const { scheduleImport } = await import('../components/chat/attachmentQueue');
    let finish!: () => void;
    scheduleImport('first', {
      isValid: () => true, read: () => new Promise<void>(resolve => { finish = resolve; }), onError: vi.fn(),
    });
    registerSettingsFlushListener();
    try {
      await triggerFlush();
      expect(emitMock).toHaveBeenCalledWith('codepapr:flush-complete', { request: 23, lang: 'en', ok: false, unsent: true });
    } finally { finish(); }
    await triggerFlush();
    expect(emitMock).toHaveBeenLastCalledWith('codepapr:flush-complete', { request: 23, lang: 'en', ok: true });
  });

  it('waits for an in-progress permission save before checking the settings queue', async () => {
    const { queueSettingsFormSave } = await import('./settingsFormStorage');
    let done!: () => void;
    const permission = new Promise<void>((resolve) => { done = resolve; });
    const saving = queueSettingsFormSave(async () => {
      await permission;
      expect(flushAppSettingsSavesMock).not.toHaveBeenCalled();
    });
    registerSettingsFlushListener();
    await triggerFlush();
    expect(emitMock).not.toHaveBeenCalled();
    done();
    await saving;
    await vi.waitFor(() => expect(emitMock).toHaveBeenCalledOnce());
    expect(flushAppSettingsSavesMock).toHaveBeenCalledOnce();
  });

  it('retries the latest settings when the last queued save failed', async () => {
    registerSettingsFlushListener();

    let pendingResolve!: () => void;
    flushAppSettingsSavesMock.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          pendingResolve = () => resolve(false);
        }),
    );

    const flushPromise = (async () => {
      listenerCallback!();
      await new Promise((resolve) => setTimeout(resolve, 0));
    })();

    // 在途保存未完成前，不应发送最终保存
    expect(queueAppSettingsSaveMock).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(flushAppSettingsSavesMock).toHaveBeenCalledOnce());
    pendingResolve();
    await flushPromise;

    expect(queueAppSettingsSaveMock).toHaveBeenCalledWith(
      expect.objectContaining({ lang: 'en' }),
    );
    expect(flushCharactersStateMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the window alive until background activity and queued projects finish, even when settings fail', async () => {
    let resolveActivity!: () => void;
    let resolveProjects!: () => void;
    flushActivity.mockReturnValueOnce(new Promise<void>((resolve) => { resolveActivity = resolve; }));
    drainProjects.mockReturnValueOnce(new Promise<void>((resolve) => { resolveProjects = resolve; }));
    flushAppSettingsSavesMock.mockResolvedValueOnce(false);
    queueAppSettingsSaveMock.mockRejectedValueOnce(new Error('fixture save failure'));
    registerSettingsFlushListener();
    await triggerFlush();
    expect(emitMock).not.toHaveBeenCalled();
    expect(flushConversation).toHaveBeenCalledTimes(1);
    expect(drainProjects).not.toHaveBeenCalled();
    resolveActivity();
    await vi.waitFor(() => expect(drainProjects).toHaveBeenCalledTimes(1));
    expect(emitMock).not.toHaveBeenCalled();
    resolveProjects();
    await vi.waitFor(() => expect(emitMock).toHaveBeenCalledWith('codepapr:flush-complete', { request: 23, lang: 'en', ok: false }));
    expect(emitMock).toHaveBeenCalledTimes(1);
  });

  it('skips the final settings save when the store is not persistable', async () => {
    flushAppSettingsSavesMock.mockResolvedValueOnce(false);
    storeState = {
      _sessionInputState: {}, queuedMessages: {}, setQueuePaused: vi.fn(),
      _saveBaseline: new ProjectSaveBaseline(),
      settingsLoaded: true,
      _settingsPersistable: false,
      settings: normalizeSettings({}),
    };
    registerSettingsFlushListener();
    await triggerFlush();

    expect(flushAppSettingsSavesMock).toHaveBeenCalledTimes(1);
    expect(queueAppSettingsSaveMock).not.toHaveBeenCalled();
    expect(flushCharactersStateMock).toHaveBeenCalledTimes(1);
  });
});
