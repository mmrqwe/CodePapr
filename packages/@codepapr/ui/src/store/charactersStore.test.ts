import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectSessionMeta } from '../utils/projectStorage';

interface BindingState {
  workspacePath: string;
  activeSessionId: string | null;
  sessions: ProjectSessionMeta[];
  archivedSessions: ProjectSessionMeta[];
}

const {
  loadCharactersSnapshotMock, saveCharactersStateMock, toastErrorMock,
  invokeMock, setAgentStateMock, getAgentStateMock, workspaceRevisionMock, removeActivityMock,
} = vi.hoisted(() => ({
  loadCharactersSnapshotMock: vi.fn(),
  saveCharactersStateMock: vi.fn(),
  toastErrorMock: vi.fn(),
  invokeMock: vi.fn(),
  setAgentStateMock: vi.fn(),
  getAgentStateMock: vi.fn<() => BindingState>(),
  workspaceRevisionMock: vi.fn(() => 0),
  removeActivityMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

vi.mock('../utils/characterStorage', () => ({
  CHARACTER_LIBRARY_CONFLICT: 'character-library-conflict',
  loadCharactersSnapshot: loadCharactersSnapshotMock,
  saveCharactersState: saveCharactersStateMock,
}));

vi.mock('./toastStore', () => ({
  toast: { error: toastErrorMock, success: vi.fn(), warning: vi.fn() },
}));

vi.mock('./agentStore', () => ({
  useAgentStore: { setState: setAgentStateMock, getState: getAgentStateMock },
  getWorkspaceSelectionRevision: workspaceRevisionMock,
}));

vi.mock('./characterActivityStore', () => ({
  removeCharacterActivity: removeActivityMock,
}));

import { useCharactersStore, applySessionCharacterMap } from './charactersStore';
import type { CharacterProfile } from '../utils/characterTypes';

function character(id: string, name: string): CharacterProfile {
  return {
    id,
    name,
    avatarDataUrl: null,
    description: '',
    personality: '',
    scenario: '',
    firstMessage: '',
    exampleMessages: '',
    systemPrompt: '',
    postHistoryInstructions: '',
    tags: [],
    creator: '',
    characterVersion: '',
    source: 'manual',
    createdAt: '',
    updatedAt: '',
  };
}

function mockLibrary(characters: CharacterProfile[] = [], revision = 0): void {
  loadCharactersSnapshotMock.mockResolvedValueOnce({ state: { version: 1, activeCharacterId: null, characters }, revision });
}

function mockBindingState(patch: Partial<BindingState> = {}): BindingState {
  const state: BindingState = { workspacePath: '', activeSessionId: null, sessions: [], archivedSessions: [], ...patch };
  getAgentStateMock.mockReturnValue(state);
  setAgentStateMock.mockImplementation((update: (state: BindingState) => Partial<BindingState>) => {
    Object.assign(state, update(state));
  });
  return state;
}

function session(id: string, activeCharacterId: string | null = null): ProjectSessionMeta {
  return { id, name: id, provider: 'deepseek', model: 'test-model', createdAt: 100, activeCharacterId };
}

describe('useCharactersStore persist guard', () => {
  beforeEach(() => {
    loadCharactersSnapshotMock.mockReset();
    saveCharactersStateMock.mockReset();
    toastErrorMock.mockReset();
    invokeMock.mockReset().mockResolvedValue(undefined);
    setAgentStateMock.mockReset();
    mockBindingState();
    workspaceRevisionMock.mockReset().mockReturnValue(0);
    removeActivityMock.mockReset().mockResolvedValue(undefined);
    saveCharactersStateMock.mockImplementation(async (_, expectedRevision: number) => expectedRevision + 10);
    useCharactersStore.setState({
      loaded: false,
      loading: false,
      revision: null,
      characters: [],
      activeCharacterId: null,
    });
  });

  afterEach(() => {
    useCharactersStore.setState({
      loaded: false,
      loading: false,
      revision: null,
      characters: [],
      activeCharacterId: null,
    });
  });

  it('does not persist when load failed', async () => {
    loadCharactersSnapshotMock.mockRejectedValue(new Error('disk missing'));
    await useCharactersStore.getState().loadCharacters();
    expect(useCharactersStore.getState().loaded).toBe(false);

    const saved = await useCharactersStore.getState().upsertCharacter({
      id: 'char_new',
      name: 'Ada',
      avatarDataUrl: null,
      description: '',
      personality: '',
      scenario: '',
      firstMessage: '',
      exampleMessages: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      tags: [],
      creator: '',
      characterVersion: '',
      source: 'manual',
      createdAt: '',
      updatedAt: '',
    });

    expect(saved).toBe(false);
    expect(saveCharactersStateMock).not.toHaveBeenCalled();
    expect(toastErrorMock).toHaveBeenCalled();
  });

  it('persists after a successful load', async () => {
    mockLibrary();
    await useCharactersStore.getState().loadCharacters();
    expect(useCharactersStore.getState().loaded).toBe(true);

    const saved = await useCharactersStore.getState().upsertCharacter({
      id: 'char_new',
      name: 'Ada',
      avatarDataUrl: null,
      description: '',
      personality: '',
      scenario: '',
      firstMessage: '',
      exampleMessages: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      tags: [],
      creator: '',
      characterVersion: '',
      source: 'manual',
      createdAt: '',
      updatedAt: '',
    });

    expect(saved).toBe(true);
    expect(saveCharactersStateMock).toHaveBeenCalledTimes(1);
    expect(saveCharactersStateMock.mock.calls[0]?.[0].characters).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'char_new', name: 'Ada' })])
    );
    expect(saveCharactersStateMock.mock.calls[0]?.[0].activeCharacterId).toBeNull();
  });

  it('reports failure and keeps the chain usable when a save rejects', async () => {
    mockLibrary();
    await useCharactersStore.getState().loadCharacters();

    saveCharactersStateMock.mockRejectedValueOnce(new Error('db locked'));
    const failed = await useCharactersStore.getState().upsertCharacter(character('char_a', 'Ada'));
    expect(failed).toBe(false);
    expect(toastErrorMock).toHaveBeenCalledTimes(1);

    const recovered = await useCharactersStore.getState().upsertCharacter(character('char_b', 'Grace'));
    expect(recovered).toBe(true);
    expect(saveCharactersStateMock).toHaveBeenCalledTimes(2);
    expect(saveCharactersStateMock.mock.calls[1]?.[0].characters).toEqual([character('char_b', 'Grace')]);
  });

  it('keeps rejected avatar and voice changes out of the roster and the next unrelated save', async () => {
    const original = {
      ...character('char_original', 'Original'),
      avatarPath: '/fixture/avatars/old.png',
      voice: { enabled: true, engine: 'gpt-sovits' as const, speed: 1, referenceSamplePath: '/fixture/voices/old.wav' },
    };
    const other = character('char_other', 'Other');
    useCharactersStore.setState({ loaded: true, revision: 7, characters: [original, other] });
    const draft = {
      ...original,
      avatarPath: undefined,
      avatarDataUrl: 'data:image/png;base64,AAAA',
      voice: { ...original.voice, referenceSamplePath: '/fixture/voices/new.wav' },
    };
    const avatarPath = '/fixture/avatars/by-content/new.png';
    invokeMock.mockResolvedValue(avatarPath);
    let rejectSave!: (error: Error) => void;
    saveCharactersStateMock.mockImplementationOnce(() => new Promise<number>((_, reject) => { rejectSave = reject; }));
    const first = useCharactersStore.getState().upsertCharacter(draft);
    await vi.waitFor(() => expect(saveCharactersStateMock).toHaveBeenCalledTimes(1));
    expect(saveCharactersStateMock.mock.calls[0]?.[0].characters[0]).toMatchObject({
      avatarPath,
      voice: draft.voice,
    });
    expect(useCharactersStore.getState()).toMatchObject({ characters: [original, other], revision: 7 });

    const updated = { ...other, name: 'Edited' };
    const second = useCharactersStore.getState().upsertCharacter(updated);
    rejectSave(new Error('db locked'));
    expect(await first).toBe(false);
    expect(await second).toBe(true);
    expect(saveCharactersStateMock).toHaveBeenLastCalledWith(expect.objectContaining({ characters: [original, updated] }), 7);
    expect(useCharactersStore.getState()).toMatchObject({ characters: [original, updated], revision: 17 });

    expect(await useCharactersStore.getState().upsertCharacter(draft)).toBe(true);
    expect(useCharactersStore.getState()).toMatchObject({
      characters: [{ ...draft, avatarPath }, updated],
      revision: 27,
    });
  });

  it('times out a hung save and lets later saves proceed', async () => {
    vi.useFakeTimers();
    try {
      mockLibrary();
      await useCharactersStore.getState().loadCharacters();

      saveCharactersStateMock.mockImplementationOnce(() => new Promise(() => {}));
      const hung = useCharactersStore.getState().upsertCharacter(character('char_hang', 'Ada'));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await hung).toBe(false);

      vi.useRealTimers();
      const next = await useCharactersStore.getState().upsertCharacter(character('char_next', 'Grace'));
      expect(next).toBe(true);
      expect(saveCharactersStateMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('loads and migrates the avatar before an initial queued mutation persists', async () => {
    const original = { ...character('char_legacy', 'Legacy'), avatarDataUrl: 'data:image/png;base64,aaaa' };
    mockLibrary([original], 3);
    invokeMock.mockResolvedValueOnce('/fixture/avatars/char_legacy.png');

    expect(await useCharactersStore.getState().upsertCharacter(character('char_new', 'New'))).toBe(true);
    expect(saveCharactersStateMock.mock.calls.map(([state]) => state.characters.map((entry: CharacterProfile) => entry.id)))
      .toEqual([['char_legacy'], ['char_legacy', 'char_new']]);
    expect(saveCharactersStateMock.mock.calls.map(([, revision]) => revision)).toEqual([3, 13]);
    expect(saveCharactersStateMock.mock.calls[0]?.[0].characters[0]).toMatchObject({
      avatarPath: '/fixture/avatars/char_legacy.png', avatarDataUrl: null,
    });
  });

  it('does not publish a writable baseline if the initial avatar migration conflicts', async () => {
    const original = { ...character('char_legacy', 'Legacy'), avatarDataUrl: 'data:image/png;base64,aaaa' };
    mockLibrary([original], 4);
    invokeMock.mockResolvedValueOnce('/fixture/avatars/char_legacy.png');
    saveCharactersStateMock.mockRejectedValueOnce('RPC error [-32603]: character-library-conflict');

    const draft = character('char_new', 'Draft');
    expect(await useCharactersStore.getState().upsertCharacter(draft)).toBe(false);
    expect(useCharactersStore.getState()).toMatchObject({ loaded: false, loading: false, revision: null });
    expect(saveCharactersStateMock).toHaveBeenCalledTimes(1);

    const updated = character(original.id, 'Updated in another window');
    mockLibrary([updated], 31);
    expect(await useCharactersStore.getState().upsertCharacter(draft)).toBe(true);
    expect(saveCharactersStateMock).toHaveBeenLastCalledWith(expect.objectContaining({ characters: [updated, draft] }), 31);
  });

  it('keeps a failed deletion retryable and serializes unrelated edits before confirmed cleanup', async () => {
    const original = { ...character('char_original', 'Original'), avatarPath: '/fixture/avatars/char_original.png' };
    const other = character('char_other', 'Other');
    const bindings = mockBindingState({
      workspacePath: '/workspace/a',
      activeSessionId: 'active',
      sessions: [session('active', original.id), session('other', other.id)],
      archivedSessions: [session('archived', original.id)],
    });
    useCharactersStore.setState({ loaded: true, revision: 7, characters: [original, other], activeCharacterId: original.id });
    let rejectDelete!: (error: Error) => void;
    saveCharactersStateMock.mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectDelete = reject; }));

    const deleted = useCharactersStore.getState().deleteCharacter(original.id);
    await vi.waitFor(() => expect(saveCharactersStateMock).toHaveBeenCalledTimes(1));
    const edited = useCharactersStore.getState().upsertCharacter({ ...other, name: 'Edited' });
    expect(useCharactersStore.getState().characters).toEqual([original, other]);
    expect(invokeMock).not.toHaveBeenCalled();
    rejectDelete(new Error('db locked'));

    expect(await deleted).toBe(false);
    expect(await edited).toBe(true);
    expect(useCharactersStore.getState().activeCharacterId).toBe(original.id);
    expect(saveCharactersStateMock.mock.calls[1]?.[0].characters).toMatchObject([original, { id: other.id, name: 'Edited' }]);
    expect(invokeMock).not.toHaveBeenCalled();
    expect(setAgentStateMock).not.toHaveBeenCalled();
    expect(removeActivityMock).not.toHaveBeenCalled();

    expect(await useCharactersStore.getState().deleteCharacter(original.id)).toBe(true);
    expect(useCharactersStore.getState().characters).toMatchObject([{ id: other.id, name: 'Edited' }]);
    expect(useCharactersStore.getState().activeCharacterId).toBeNull();
    expect(setAgentStateMock).toHaveBeenCalledOnce();
    expect(bindings.sessions.map((entry) => entry.activeCharacterId)).toEqual([null, other.id]);
    expect(bindings.archivedSessions[0]?.activeCharacterId).toBeNull();
    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('clear_session_character_bindings', { workspacePath: '/workspace/a', characterId: original.id });
      expect(invokeMock).toHaveBeenCalledWith('tts_delete_character_voices', { characterId: original.id });
      expect(invokeMock).toHaveBeenCalledTimes(2);
      expect(removeActivityMock).toHaveBeenCalledExactlyOnceWith(original.id);
    });
  });

  it('persists only the clicked session and keeps the current role after a session switch', async () => {
    const role = character('role-a', 'Role A');
    const state = mockBindingState({
      workspacePath: '/workspace/a', activeSessionId: 'a', sessions: [session('a'), session('b', 'role-b')],
    });
    useCharactersStore.setState({ loaded: true, characters: [role] });
    let acknowledge!: () => void;
    invokeMock.mockImplementationOnce(() => new Promise<void>((resolve) => { acknowledge = resolve; }));
    const binding = useCharactersStore.getState().setActiveCharacter(role.id);
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledExactlyOnceWith('set_session_character', {
      workspacePath: '/workspace/a', sessionId: 'a', expectedCreatedAt: 100, characterId: role.id,
    }));
    expect(state.sessions[0]?.activeCharacterId).toBeNull();
    state.activeSessionId = 'b';
    useCharactersStore.setState({ activeCharacterId: 'role-b' });
    acknowledge();
    expect(await binding).toBe(false);
    expect(state.sessions.map((entry) => entry.activeCharacterId)).toEqual([role.id, 'role-b']);
    expect(useCharactersStore.getState().activeCharacterId).toBe('role-b');
  });

  it('discards a pending selection after the workspace is reopened', async () => {
    const role = character('role-a', 'Role A');
    const state = mockBindingState({ workspacePath: '/workspace/a', activeSessionId: 'a', sessions: [session('a')] });
    let completeLoad!: (value: unknown) => void;
    loadCharactersSnapshotMock.mockImplementationOnce(() => new Promise((resolve) => { completeLoad = resolve; }));
    const binding = useCharactersStore.getState().setActiveCharacter(role.id);
    workspaceRevisionMock.mockReturnValue(2);
    completeLoad({ state: { version: 1, characters: [role] }, revision: 1 });
    expect(await binding).toBe(false);
    expect(invokeMock).not.toHaveBeenCalled();
    expect(state.sessions[0]?.activeCharacterId).toBeNull();
  });

  it('keeps the applied role on failure and sends an explicit null when disabling', async () => {
    const role = character('role-a', 'Role A');
    const state = mockBindingState({ workspacePath: '/workspace/a', activeSessionId: 'a', sessions: [session('a', role.id)] });
    useCharactersStore.setState({ loaded: true, characters: [role], activeCharacterId: role.id });
    invokeMock.mockRejectedValueOnce('RPC error [-32603]: session-character-conflict');
    expect(await useCharactersStore.getState().setActiveCharacter(null)).toBe(false);
    expect(state.sessions[0]?.activeCharacterId).toBe(role.id);
    expect(useCharactersStore.getState().activeCharacterId).toBe(role.id);
    expect(toastErrorMock).toHaveBeenCalledOnce();

    expect(await useCharactersStore.getState().setActiveCharacter(null)).toBe(true);
    expect(invokeMock).toHaveBeenLastCalledWith('set_session_character', {
      workspacePath: '/workspace/a', sessionId: 'a', expectedCreatedAt: 100, characterId: null,
    });
    expect(state.sessions[0]?.activeCharacterId).toBeNull();
    expect(useCharactersStore.getState().activeCharacterId).toBeNull();
  });

  it('keeps the local role and assets after a deletion save times out', async () => {
    vi.useFakeTimers();
    try {
      const role = character('char_timeout', 'Timeout');
      useCharactersStore.setState({ loaded: true, revision: 7, characters: [role], activeCharacterId: role.id });
      let acknowledge!: (revision: number) => void;
      saveCharactersStateMock.mockImplementationOnce(() => new Promise<number>((resolve) => { acknowledge = resolve; }));

      const deletion = useCharactersStore.getState().deleteCharacter(role.id);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await deletion).toBe(false);
      acknowledge(17);
      await vi.advanceTimersByTimeAsync(0);
      expect(useCharactersStore.getState().characters).toEqual([role]);
      expect(useCharactersStore.getState().activeCharacterId).toBe(role.id);
      expect(invokeMock).not.toHaveBeenCalled();
      expect(setAgentStateMock).not.toHaveBeenCalled();
      expect(removeActivityMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects queued stale edits after a conflict and uses the fresh revision only on explicit retry', async () => {
    const role = character('char_conflict', 'Delete Me');
    useCharactersStore.setState({ loaded: true, revision: 7, characters: [role], activeCharacterId: role.id });
    let rejectDelete!: (reason: unknown) => void;
    saveCharactersStateMock.mockImplementationOnce(() => new Promise<number>((_, reject) => { rejectDelete = reject; }));
    const deletion = useCharactersStore.getState().deleteCharacter(role.id);
    await vi.waitFor(() => expect(saveCharactersStateMock).toHaveBeenCalledWith(expect.objectContaining({ characters: [] }), 7));
    const staleDraft = useCharactersStore.getState().upsertCharacter(character('char_draft', 'Queued Draft'));
    rejectDelete(new Error('RPC error [-32603]: character-library-conflict'));

    expect(await deletion).toBe(false);
    expect(await staleDraft).toBe(false);
    expect(useCharactersStore.getState()).toMatchObject({ loaded: false, revision: null, characters: [role] });
    expect(loadCharactersSnapshotMock).not.toHaveBeenCalled();
    expect(saveCharactersStateMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).not.toHaveBeenCalled();
    expect(removeActivityMock).not.toHaveBeenCalled();

    const remote = character('char_remote', 'Saved Elsewhere');
    mockLibrary([role, remote], 50);
    expect(await useCharactersStore.getState().deleteCharacter(role.id)).toBe(true);
    expect(loadCharactersSnapshotMock).toHaveBeenCalledWith({ requireComplete: true });
    expect(saveCharactersStateMock).toHaveBeenLastCalledWith(expect.objectContaining({ characters: [remote] }), 50);
    expect(useCharactersStore.getState()).toMatchObject({ loaded: true, revision: 60, characters: [remote] });
    await vi.waitFor(() => expect(removeActivityMock).toHaveBeenCalledExactlyOnceWith(role.id));
  });

  it('allows other roles to save while cleanup is pending without recreating the same role', async () => {
    const role = character('char_cleanup', 'Needs Cleanup');
    const other = character('char_else', 'Else');
    useCharactersStore.setState({ loaded: true, revision: 7, characters: [role, other] });
    let finishCleanup!: () => void;
    invokeMock.mockImplementation(async (method) => {
      if (method === 'tts_delete_character_voices') {
        await new Promise<void>((resolve) => { finishCleanup = resolve; });
      }
    });

    expect(await useCharactersStore.getState().deleteCharacter(role.id)).toBe(true);
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledWith('tts_delete_character_voices', { characterId: role.id }));
    expect(await useCharactersStore.getState().upsertCharacter({ ...other, name: 'Edited' })).toBe(true);
    expect(await useCharactersStore.getState().upsertCharacter(role)).toBe(false);
    expect(useCharactersStore.getState().characters).toMatchObject([{ id: other.id, name: 'Edited' }]);
    expect(saveCharactersStateMock).toHaveBeenCalledTimes(2);

    finishCleanup();
    await vi.waitFor(async () => expect(await useCharactersStore.getState().upsertCharacter(role)).toBe(true));
  });

  it('strips avatar data URLs from the persisted blob', async () => {
    mockLibrary();
    invokeMock.mockResolvedValue('/home/.codepapr/avatars/char_img.png');
    await useCharactersStore.getState().loadCharacters();
    await useCharactersStore.getState().upsertCharacter({
      id: 'char_img',
      name: 'Ada',
      avatarDataUrl: 'data:image/png;base64,aaaa',
      description: '',
      personality: '',
      scenario: '',
      firstMessage: '',
      exampleMessages: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      tags: [],
      creator: '',
      characterVersion: '',
      source: 'manual',
      createdAt: '',
      updatedAt: '',
    });
    expect(saveCharactersStateMock.mock.calls[0]?.[0].characters[0]?.avatarDataUrl).toBeNull();
    expect(saveCharactersStateMock.mock.calls[0]?.[0].characters[0]?.avatarPath).toBe(
      '/home/.codepapr/avatars/char_img.png'
    );
  });

  it('keeps the data URL in the persisted blob when the avatar file could not be written', async () => {
    mockLibrary();
    invokeMock.mockRejectedValue(new Error('disk full'));
    await useCharactersStore.getState().loadCharacters();
    await useCharactersStore.getState().upsertCharacter({
      id: 'char_img_fail',
      name: 'Ada',
      avatarDataUrl: 'data:image/png;base64,aaaa',
      description: '',
      personality: '',
      scenario: '',
      firstMessage: '',
      exampleMessages: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      tags: [],
      creator: '',
      characterVersion: '',
      source: 'manual',
      createdAt: '',
      updatedAt: '',
    });
    const persisted = saveCharactersStateMock.mock.calls[0]?.[0].characters[0];
    expect(persisted?.avatarDataUrl).toBe('data:image/png;base64,aaaa');
    expect(persisted?.avatarPath).toBeUndefined();
  });
});

describe('applySessionCharacterMap', () => {
  it('reads legacy entries only for sessions without a normalized role value', () => {
    expect(
      applySessionCharacterMap(
        [
          { id: 's1', activeCharacterId: null },
          { id: 's2', activeCharacterId: 'normalized' },
          { id: 's3' },
          { id: 's4' },
        ],
        { s1: 'stale', s2: 'stale', s3: 'legacy', unknown: 'another' }
      )
    ).toEqual([
      { id: 's1', activeCharacterId: null },
      { id: 's2', activeCharacterId: 'normalized' },
      { id: 's3', activeCharacterId: 'legacy' },
      { id: 's4', activeCharacterId: null },
    ]);
  });
});
