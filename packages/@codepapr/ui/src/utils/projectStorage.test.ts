import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectMessage, ProjectStateSnapshot } from './projectStorage';

interface DeferredWrite {
  workspacePath: string;
  stateJson: string;
  resolve: () => void;
  reject: (error: Error) => void;
}

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<
    (command: string, payload?: Record<string, unknown>) => Promise<
      { stateJson: string | null; dbPath: string } | { messagesJson: string; revision: string } | { revision: string } | void
    >
  >(async () => undefined),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

function buildSnapshot(messageContents: string[]): ProjectStateSnapshot {
  return {
    version: 1 as const,
    sessions: [
      {
        id: 'session-1',
        name: '恢复会话',
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
        createdAt: 1,
      },
    ],
    activeSessionId: 'session-1',
    sessionMessages: {
      'session-1': messageContents.map((content, index): ProjectMessage => {
        const role: ProjectMessage['role'] = index % 2 === 0 ? 'user' : 'assistant';

        return {
          id: `message-${index + 1}`,
          role,
          content,
          timestamp: index + 1,
        };
      }),
    },
    cumulativeStats: {
      totalCacheRead: 0,
      totalCacheCreation: 0,
      totalInput: 0,
      totalOutput: 0,
      promptCacheHitTokens: 0,
      promptCacheMissTokens: 0,
      rounds: 0,
    },
    sessionCumulativeStats: {
      'session-1': {
        totalCacheRead: 0,
        totalCacheCreation: 0,
        totalInput: 0,
        totalOutput: 0,
        promptCacheHitTokens: 0,
        promptCacheMissTokens: 0,
        rounds: 0,
      },
    },
    projectDiagnosticsReport: null,
    updatedAt: 1,
  };
}

async function flushMicrotasks(rounds = 10): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await Promise.resolve();
  }
}

describe('projectStorage', () => {
  let storedStateJsonByWorkspace: Map<string, string>;
  let deferredStateWrites: DeferredWrite[];
  let deferStateWrites: boolean;

  beforeEach(() => {
    vi.resetModules();
    storedStateJsonByWorkspace = new Map([
      ['/tmp/codepapr-test', JSON.stringify(buildSnapshot([]), null, 2)],
    ]);
    deferredStateWrites = [];
    deferStateWrites = false;

    invokeMock.mockReset();
    invokeMock.mockImplementation(async (command: string, payload?: Record<string, unknown>) => {
      if (command === 'load_project_state') {
        const workspacePath = String(payload?.workspacePath ?? '');
        return {
          stateJson: storedStateJsonByWorkspace.get(workspacePath) ?? null,
          dbPath: `${workspacePath}/.CodePapr/project.sqlite`,
        };
      }

      if (command === 'save_project_state') {
        const workspacePath = String(payload?.workspacePath ?? '');
        const stateJson = String(payload?.stateJson ?? '');

        if (deferStateWrites) {
          return await new Promise<void>((resolve, reject) => {
            deferredStateWrites.push({
              workspacePath,
              stateJson,
              resolve: () => {
                storedStateJsonByWorkspace.set(workspacePath, stateJson);
                resolve();
              },
              reject,
            });
          });
        }

        storedStateJsonByWorkspace.set(workspacePath, stateJson);
        return;
      }

      throw new Error(`Unexpected invoke call: ${command}`);
    });
  });

  it('drains possible Windows aliases but shares message revisions only for identical spellings', async () => {
    const { enqueueProjectStateSave, waitForPendingProjectStateSave, captureMessageBatchBaseline,
      rememberLoadedMessageBatch, saveMessageBatch } = await import('./projectStorage');
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    try {
      const path = 'C:\\项目 A\\Source';
      const slash = 'c:/项目 A/Source/';
      const other = 'C:/项目 A/source';
      const saving = enqueueProjectStateSave(path, () => wait);
      const loaded = vi.fn();
      const reading = waitForPendingProjectStateSave(other).then(loaded);
      await flushMicrotasks();
      expect(loaded).not.toHaveBeenCalled();
      release();
      await Promise.all([saving, reading]);
      const session = buildSnapshot([]).sessions[0];
      rememberLoadedMessageBatch(path, session.id, [], 'known');
      const original = captureMessageBatchBaseline(slash, session.id);
      expect(original.revision).toBe('known');
      expect(captureMessageBatchBaseline(other, session.id)).not.toBe(original);
      invokeMock.mockResolvedValueOnce({ revision: 'saved' });
      await saveMessageBatch(other, session, []);
      expect(invokeMock).toHaveBeenCalledWith('save_message_batch', expect.objectContaining({ workspacePath: other }));
      expect(original.revision).toBe('known');
    } finally {
      release();
      Object.defineProperty(process, 'platform', { value: platform });
    }
  });

  it('omits role bindings from ordinary metadata, transcript, and compatibility saves', async () => {
    const { saveSession, saveMessageBatch, saveProjectState } = await import('./projectStorage');
    const workspace = '/tmp/role-isolated-saves';
    const snapshot = buildSnapshot([]);
    const session = { ...snapshot.sessions[0]!, activeCharacterId: 'stale-role' };
    invokeMock.mockImplementationOnce(async () => undefined).mockResolvedValueOnce({ revision: 'rev-1' });

    await saveSession(workspace, session);
    await saveMessageBatch(workspace, session, []);
    await saveProjectState(workspace, { ...snapshot, sessions: [session] });

    const writes = invokeMock.mock.calls;
    expect(writes.map(([command]) => command)).toEqual(['save_session', 'save_message_batch', 'save_project_state']);
    expect(JSON.parse(String(writes[0]?.[1]?.sessionJson))).not.toHaveProperty('activeCharacterId');
    expect(JSON.parse(String(writes[1]?.[1]?.sessionJson))).not.toHaveProperty('activeCharacterId');
    expect(JSON.parse(String(writes[2]?.[1]?.stateJson)).sessions[0]).not.toHaveProperty('activeCharacterId');
  });

  it('serializes overlapping saves so the newest chat history wins', async () => {
    const { saveProjectState } = await import('./projectStorage');
    deferStateWrites = true;

    const firstSave = saveProjectState('/tmp/codepapr-test', buildSnapshot(['较早消息']));
    const secondSave = saveProjectState('/tmp/codepapr-test', buildSnapshot(['较早消息', '较新消息']));

    await flushMicrotasks();
    expect(deferredStateWrites).toHaveLength(1);
  expect(JSON.parse(deferredStateWrites[0]!.stateJson).sessionMessages['session-1']).toHaveLength(1);

    deferredStateWrites[0]!.resolve();
    await flushMicrotasks();

    expect(deferredStateWrites).toHaveLength(2);
  expect(JSON.parse(deferredStateWrites[1]!.stateJson).sessionMessages['session-1']).toHaveLength(2);

    deferredStateWrites[1]!.resolve();
    await Promise.all([firstSave, secondSave]);

  const finalState = JSON.parse(storedStateJsonByWorkspace.get('/tmp/codepapr-test') ?? '{}');
    expect(finalState.sessionMessages['session-1']).toHaveLength(2);
    expect(finalState.sessionMessages['session-1'][1].content).toBe('较新消息');
  });

  it('waits for an in-flight save before loading chat history', async () => {
    const { loadProjectState, saveProjectState } = await import('./projectStorage');
    deferStateWrites = true;

    const savePromise = saveProjectState('/tmp/codepapr-test', buildSnapshot(['最新历史']));
    await flushMicrotasks();
    expect(deferredStateWrites).toHaveLength(1);

    let resolved = false;
    const loadPromise = loadProjectState('/tmp/codepapr-test').then((snapshot) => {
      resolved = true;
      return snapshot;
    });

    await flushMicrotasks();
    expect(resolved).toBe(false);

    deferredStateWrites[0]!.resolve();
    await savePromise;

    const loaded = await loadPromise;
    expect(loaded.sessionMessages['session-1'][0].content).toBe('最新历史');
  });

  it('waits for later saves on the same project and drains every workspace on exit', async () => {
    const { saveProjectState, waitForAllProjectStateSaves, waitForPendingProjectStateSave } =
      await import('./projectStorage');
    deferStateWrites = true;
    const first = saveProjectState('/a', buildSnapshot(['old']));
    const completed: string[] = [];
    const read = waitForPendingProjectStateSave('/a').then(() => completed.push('a'));
    const exit = waitForAllProjectStateSaves().then(() => completed.push('all'));
    const second = saveProjectState('/a', buildSnapshot(['new']));
    const other = saveProjectState('/b', buildSnapshot(['other'])).catch(() => undefined);
    await flushMicrotasks();
    deferredStateWrites[0]!.resolve();
    await first;
    await flushMicrotasks();
    expect(completed).toEqual([]);
    expect(deferredStateWrites.map((write) => write.workspacePath)).toEqual(['/a', '/b', '/a']);
    deferredStateWrites[2]!.resolve();
    await Promise.all([second, read]);
    expect(completed).toEqual(['a']);
    deferredStateWrites[1]!.reject(new Error('disk full'));
    await Promise.all([other, exit]);
    expect(completed).toEqual(['a', 'all']);
  });

  it('continues saving newer snapshots after an earlier write fails', async () => {
    const { saveProjectState } = await import('./projectStorage');
    deferStateWrites = true;

    const firstSave = saveProjectState('/tmp/codepapr-test', buildSnapshot(['旧历史']));
    const firstSaveFailure = expect(firstSave).rejects.toThrow('disk full');
    const secondSave = saveProjectState('/tmp/codepapr-test', buildSnapshot(['旧历史', '恢复后的新历史']));

    await flushMicrotasks();
    expect(deferredStateWrites).toHaveLength(1);
    deferredStateWrites[0]!.reject(new Error('disk full'));
    await flushMicrotasks();

    expect(deferredStateWrites).toHaveLength(2);
    deferredStateWrites[1]!.resolve();

    await firstSaveFailure;
    await expect(secondSave).resolves.toBeUndefined();

    const finalState = JSON.parse(storedStateJsonByWorkspace.get('/tmp/codepapr-test') ?? '{}');
    expect(finalState.sessionMessages['session-1']).toHaveLength(2);
    expect(finalState.sessionMessages['session-1'][1].content).toBe('恢复后的新历史');
  });

  it('persists skill enablement inside the project sqlite snapshot payload', async () => {
    const { loadProjectState, saveProjectState } = await import('./projectStorage');

    await saveProjectState('/tmp/codepapr-test', {
      ...buildSnapshot([]),
      skillEnabledById: {
        search: false,
      },
    });

    const loaded = await loadProjectState('/tmp/codepapr-test');
    expect(loaded.skillEnabledById).toEqual({ search: false });
  });

  it('writes changed session metadata once without re-saving messages or overwriting character bindings', async () => {
    const { rememberLoadedMessageBatch, saveMessageBatch } = await import('./projectStorage');
    const workspace = '/tmp/codepapr-session-metadata';
    const session = buildSnapshot([]).sessions[0]!;
    rememberLoadedMessageBatch(workspace, session.id, [], 'same', session);
    const renamed = { ...session, name: 'renamed' };
    invokeMock.mockResolvedValue(undefined);
    await saveMessageBatch(workspace, renamed, []);
    await saveMessageBatch(workspace, { ...renamed, activeCharacterId: 'character' }, []);
    expect(invokeMock.mock.calls).toEqual([
      ['save_session', { workspacePath: workspace, sessionJson: JSON.stringify(renamed) }],
    ]);
  });

  it('keeps a CLI turn when unchanged or dirty desktop history uses an older revision', async () => {
    const { loadSessionMessages, rememberLoadedMessageBatch, saveMessageBatch } = await import('./projectStorage');
    const workspace = '/tmp/codepapr-test';
    const sessionId = 'session-1';
    const session = buildSnapshot([]).sessions[0]!;
    const original = buildSnapshot(['Desktop saw this turn']).sessionMessages[sessionId]!;
    const external = buildSnapshot(['Desktop saw this turn', 'New CLI answer']).sessionMessages[sessionId]!;
    let storedMessagesJson = JSON.stringify(original);
    let storedRevision = 'desktop-read';
    invokeMock.mockImplementation(async (command, payload) => {
      if (command === 'load_session_messages') return { messagesJson: storedMessagesJson, revision: storedRevision };
      if (command === 'save_message_batch') {
        if (payload?.expectedRevision !== storedRevision) throw new Error('session-history-conflict');
        storedMessagesJson = String(payload?.messagesJson);
        return { revision: 'desktop-write' };
      }
      throw new Error(`Unexpected invoke call: ${command}`);
    });

    const desktop = await loadSessionMessages(` ${workspace} `, sessionId);
    rememberLoadedMessageBatch(` ${workspace} `, sessionId, desktop.messages, desktop.revision);
    storedMessagesJson = JSON.stringify(external);
    storedRevision = 'cli-write';
    // An unaccepted read must not replace the visible desktop baseline.
    await loadSessionMessages(workspace, sessionId);
    const unchanged = desktop.messages.map(({ timestamp, content, role, id }) => ({ timestamp, content, role, id }));
    const written = await saveMessageBatch(workspace, session, unchanged);
    expect(invokeMock.mock.calls).toEqual([
      ['load_session_messages', { workspacePath: workspace, sessionId }],
      ['load_session_messages', { workspacePath: workspace, sessionId }],
    ]);
    expect(written).toEqual({ revision: 'desktop-read', changed: false });

    await expect(saveMessageBatch(workspace, session, [])).rejects.toThrow('session-history-conflict');
    await expect(saveMessageBatch(workspace, session, [])).rejects.toThrow('session-history-conflict');
    expect(invokeMock.mock.calls.slice(2).map(([, payload]) => payload?.expectedRevision))
      .toEqual(['desktop-read', 'desktop-read']);
    expect(JSON.parse(storedMessagesJson)).toEqual(external);
  });

  it('writes changed and empty transcripts and scopes no-op detection to workspace and session', async () => {
    const { saveMessageBatch } = await import('./projectStorage');
    const workspace = '/tmp/codepapr-test';
    const otherWorkspace = '/tmp/codepapr-other';
    const sessionId = 'session-1';
    const otherSession = 'session-2';
    const session = buildSnapshot([]).sessions[0]!;
    const original = buildSnapshot(['Original']).sessionMessages[sessionId]!;
    const changed = buildSnapshot(['Changed']).sessionMessages[sessionId]!;
    invokeMock.mockImplementation(async () => ({ revision: `rev-${invokeMock.mock.calls.length}` }));

    expect(await saveMessageBatch(workspace, session, original)).toEqual({ revision: 'rev-1', changed: true });
    expect(await saveMessageBatch(workspace, session, original)).toEqual({ revision: 'rev-1', changed: false });
    expect(await saveMessageBatch(otherWorkspace, session, original)).toEqual({ revision: 'rev-2', changed: true });
    expect(await saveMessageBatch(workspace, { ...session, id: otherSession }, original))
      .toEqual({ revision: 'rev-3', changed: true });
    expect(await saveMessageBatch(workspace, session, changed)).toEqual({ revision: 'rev-4', changed: true });
    expect(await saveMessageBatch(workspace, session, [])).toEqual({ revision: 'rev-5', changed: true });
    expect(await saveMessageBatch(workspace, session, [])).toEqual({ revision: 'rev-5', changed: false });

    const writes = invokeMock.mock.calls.map(([command, payload]) => [
      command, payload?.workspacePath, payload?.sessionId, payload?.expectedRevision, JSON.parse(String(payload?.messagesJson)),
    ]);
    expect(writes).toEqual([
      ['save_message_batch', workspace, sessionId, null, original],
      ['save_message_batch', otherWorkspace, sessionId, null, original],
      ['save_message_batch', workspace, otherSession, null, original],
      ['save_message_batch', workspace, sessionId, 'rev-1', changed],
      ['save_message_batch', workspace, sessionId, 'rev-4', []],
    ]);
  });

  it('retries a failed transcript write even when the next payload is unchanged', async () => {
    const { saveMessageBatch } = await import('./projectStorage');
    const snapshot = buildSnapshot(['Needs retry']);
    const session = snapshot.sessions[0]!;
    const messages = snapshot.sessionMessages[session.id]!;
    invokeMock.mockRejectedValueOnce(new Error('disk full')).mockResolvedValueOnce({ revision: 'retry' });

    await expect(saveMessageBatch('/tmp/codepapr-test', session, messages)).rejects.toThrow('disk full');
    expect(await saveMessageBatch('/tmp/codepapr-test', session, messages))
      .toEqual({ revision: 'retry', changed: true });
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it('does not rebase a queued desktop save onto a later accepted reload', async () => {
    const { captureMessageBatchBaseline, rememberLoadedMessageBatch, saveMessageBatch } = await import('./projectStorage');
    const workspace = '/tmp/codepapr-test';
    const snapshot = buildSnapshot(['Original']);
    const session = snapshot.sessions[0]!;
    const original = snapshot.sessionMessages[session.id]!;
    const reloaded = buildSnapshot(['Original', 'Later CLI turn']).sessionMessages[session.id]!;

    rememberLoadedMessageBatch(workspace, session.id, original, 'original-revision');
    const queued = captureMessageBatchBaseline(workspace, session.id);
    rememberLoadedMessageBatch(workspace, session.id, reloaded, 'cli-revision');

    await expect(saveMessageBatch(workspace, session, [], queued)).rejects.toThrow('session-history-conflict');
    expect(invokeMock).not.toHaveBeenCalled();
    expect(await saveMessageBatch(workspace, session, reloaded)).toEqual({ revision: 'cli-revision', changed: false });
  });
});
