import { create } from 'zustand';
import {
  type CharacterProfile,
  type CharactersStateFile,
  buildCharacterSystemPrompt,
} from '../utils/characterTypes';
import { CHARACTER_LIBRARY_CONFLICT, loadCharactersSnapshot, saveCharactersState } from '../utils/characterStorage';
import {
  hydrateCharacterAvatars,
  persistCharacterAvatar,
  stripAvatarDataUrl,
} from '../utils/characterAvatar';
import { toast } from './toastStore';
import { getWorkspaceSelectionRevision, useAgentStore } from './agentStore';
import { clearSessionCharacterBindings, enqueueProjectStateSave, setSessionCharacter } from '../utils/projectStorage';

interface CharacterState {
  loaded: boolean;
  loading: boolean;
  revision: number | null;
  characters: CharacterProfile[];
  activeCharacterId: string | null;
}

interface CharacterActions {
  loadCharacters: () => Promise<void>;
  upsertCharacter: (character: CharacterProfile) => Promise<boolean>;
  deleteCharacter: (characterId: string) => Promise<boolean>;
  setActiveCharacter: (characterId: string | null, target?: CharacterBindingTarget) => Promise<boolean>;
}

interface CharacterBindingTarget {
  workspacePath: string;
  workspaceRevision: number;
  sessionId: string | null;
  createdAt?: number;
}

export function captureCharacterBindingTarget(): CharacterBindingTarget {
  const { workspacePath, activeSessionId, sessions } = useAgentStore.getState();
  return {
    workspacePath,
    workspaceRevision: getWorkspaceSelectionRevision(),
    sessionId: activeSessionId,
    createdAt: sessions.find((session) => session.id === activeSessionId)?.createdAt,
  };
}

function hasCharacterBindingTarget(target: CharacterBindingTarget): boolean {
  const { workspacePath, activeSessionId, sessions } = useAgentStore.getState();
  if (workspacePath !== target.workspacePath || getWorkspaceSelectionRevision() !== target.workspaceRevision) return false;
  if (!target.sessionId) return activeSessionId === null;
  return sessions.some((session) => session.id === target.sessionId && session.createdAt === target.createdAt);
}

export function isCharacterBindingTargetSelected(target: CharacterBindingTarget): boolean {
  return hasCharacterBindingTarget(target) && useAgentStore.getState().activeSessionId === target.sessionId;
}

function buildStateFile(state: CharacterState): CharactersStateFile {
  return {
    version: 1,
    activeCharacterId: null,
    characters: state.characters.map(stripAvatarDataUrl),
  };
}

// Mutations prepare their snapshot only after earlier saves and deletions settle.
let mutationQueue: Promise<void> = Promise.resolve();
let loadInFlight: Promise<void> | null = null;
let libraryEpoch = 0;
const pendingCharacterCleanup = new Set<string>();

/** A hung IPC call must not block the save chain forever. */
const SAVE_TIMEOUT_MS = 10_000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}超时`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function enqueueMutation(work: () => Promise<boolean>): Promise<boolean> {
  const epoch = libraryEpoch;
  const result = mutationQueue.then(() => epoch === libraryEpoch ? work() : false);
  mutationQueue = result.then(() => undefined, () => undefined);
  return result;
}

async function persistState(state: CharacterState): Promise<number | null> {
  if (state.revision === null) {
    toast.error('角色数据尚未加载成功，已跳过保存以免覆盖已有角色卡。');
    return null;
  }
  try {
    return await withTimeout(
      saveCharactersState(buildStateFile(state), state.revision), SAVE_TIMEOUT_MS, '角色数据保存',
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message === CHARACTER_LIBRARY_CONFLICT || message.endsWith(`: ${CHARACTER_LIBRARY_CONFLICT}`)) {
      libraryEpoch += 1;
      useCharactersStore.setState({ loaded: false, revision: null });
      toast.error('角色库已在另一个窗口更新。请重试保存以读取最新角色库。');
    } else {
      console.warn('Failed to persist characters state:', err);
      toast.error('角色数据保存失败，最近的更改可能未被持久化。');
    }
    return null;
  }
}

function cleanupDeletedCharacter(characterId: string, workspacePath: string): void {
  pendingCharacterCleanup.add(characterId);
  const voices = import('@tauri-apps/api/core')
    .then(({ invoke }) => invoke('tts_delete_character_voices', { characterId }))
    .catch((err) => console.warn('Failed to delete character voice files:', err));
  const activity = import('./characterActivityStore')
    .then(({ removeCharacterActivity }) => removeCharacterActivity(characterId))
    .catch((err) => console.warn('Failed to remove character activity:', err));
  const bindings = workspacePath && enqueueProjectStateSave(workspacePath, () =>
    clearSessionCharacterBindings(workspacePath, characterId)
  ).catch((err) => console.warn('Failed to clear session character after delete:', err));
  // Avatar revisions can be referenced by a pending save or another role.
  void Promise.allSettled([voices, activity, bindings]).then(() => {
    pendingCharacterCleanup.delete(characterId);
  });
}

/** 等待角色卡保存链全部落库（退出前 flush 用）。 */
export async function flushCharactersState(): Promise<void> {
  await Promise.all([loadInFlight, mutationQueue]);
}

export const useCharactersStore = create<CharacterState & CharacterActions>((set, get) => ({
  loaded: false,
  loading: false,
  revision: null,
  characters: [],
  activeCharacterId: null,
  loadCharacters: async () => {
    if (get().loaded) return;
    if (loadInFlight) return loadInFlight;
    loadInFlight = (async () => {
      const epoch = libraryEpoch;
      set({ loading: true });
      try {
        const { state: file, revision } = await loadCharactersSnapshot({ requireComplete: true });
        const characters = await hydrateCharacterAvatars(file.characters);
        const migrated = characters.some((character, index) => character.avatarPath !== file.characters[index]?.avatarPath)
          ? await persistState({ ...get(), revision, characters }) : null;
        if (epoch !== libraryEpoch) return;
        set({
          loaded: true,
          revision: migrated ?? revision,
          characters,
        });
      } catch (err) {
        console.warn('Failed to load characters:', err);
        toast.error('角色数据加载失败，已停止写入以免覆盖已有角色卡。');
        // Leave `loaded` false so a later invocation retries, and so persist
        // refuses to write an empty snapshot over disk.
        set({ loaded: false, revision: null });
      } finally {
        loadInFlight = null;
        set({ loading: false });
      }
    })();
    return loadInFlight;
  },
  upsertCharacter: (character) => enqueueMutation(async () => {
    if (pendingCharacterCleanup.has(character.id)) {
      toast.error('此角色仍在清理，请稍后再保存。');
      return false;
    }
    if (!get().loaded) {
      await get().loadCharacters();
    }
    if (!get().loaded) return false;
    const next = await persistCharacterAvatar(character);
    const previous = get();
    const exists = previous.characters.some((entry) => entry.id === next.id);
    const characters = exists
      ? previous.characters.map((entry) => entry.id === next.id ? next : entry)
      : [...previous.characters, next];
    const revision = await persistState({ ...previous, characters });
    if (revision === null) return false;
    set({ characters, revision });
    if (character.avatarDataUrl && !next.avatarPath) {
      toast.warning('角色头像未能写入磁盘，已随角色数据暂存，下次启动会自动重试。');
    }
    return true;
  }),
  deleteCharacter: (characterId) => {
    const { workspacePath } = useAgentStore.getState();
    return enqueueMutation(async () => {
      if (!get().loaded) {
        await get().loadCharacters();
      }
      const previous = get();
      if (!previous.loaded || !previous.characters.some((character) => character.id === characterId)) return false;
      const characters = previous.characters.filter((character) => character.id !== characterId);
      const revision = await persistState({ ...previous, characters });
      if (revision === null) return false;

      set((state) => ({
        characters,
        revision,
        activeCharacterId: state.activeCharacterId === characterId ? null : state.activeCharacterId,
      }));
      cleanupDeletedCharacter(characterId, workspacePath);
      if (useAgentStore.getState().workspacePath === workspacePath) {
        useAgentStore.setState((state) => {
          const clearBinding = (session: typeof state.sessions[number]) => session.activeCharacterId === characterId
            ? { ...session, activeCharacterId: null }
            : session;
          return { sessions: state.sessions.map(clearBinding), archivedSessions: state.archivedSessions.map(clearBinding) };
        });
      }
      return true;
    });
  },
  setActiveCharacter: async (characterId, target = captureCharacterBindingTarget()) => {
    const { workspacePath, sessionId, createdAt } = target;
    if (!get().loaded) await get().loadCharacters();
    const canBind = () => get().loaded && hasCharacterBindingTarget(target)
      && (characterId === null || get().characters.some((character) => character.id === characterId));
    const bind = async () => {
      if (!canBind()) return false;
      if (workspacePath && sessionId && createdAt !== undefined) {
        await setSessionCharacter(workspacePath, sessionId, createdAt, characterId);
      }
      if (!canBind()) return false;
      if (sessionId) {
        useAgentStore.setState((state) => ({
          sessions: state.sessions.map((session) => session.id === sessionId
            ? { ...session, activeCharacterId: characterId }
            : session),
        }));
      }
      if (!isCharacterBindingTargetSelected(target)) return false;
      set({ activeCharacterId: characterId });
      return true;
    };
    try {
      return workspacePath && sessionId ? await enqueueProjectStateSave(workspacePath, bind) : await bind();
    } catch (err) {
      console.warn('Failed to bind character to the current session:', err);
      if (isCharacterBindingTargetSelected(target)) toast.error('角色绑定保存失败，请重试。');
      return false;
    }
  },
}));

export function getActiveCharacterPrompt(workMode?: string): string {
  const { characters, activeCharacterId } = useCharactersStore.getState();
  if (!activeCharacterId) return '';
  const character = characters.find((c) => c.id === activeCharacterId);
  if (!character) return '';
  return buildCharacterSystemPrompt(character, workMode);
}

export function getActiveCharacter(): CharacterProfile | null {
  return getCharacterById(useCharactersStore.getState().activeCharacterId);
}

export function getCharacterById(characterId: string | null | undefined): CharacterProfile | null {
  if (!characterId) return null;
  return useCharactersStore.getState().characters.find((character) => character.id === characterId) ?? null;
}

export function syncActiveCharacterFromSession(characterId: string | null | undefined): void {
  useCharactersStore.setState({ activeCharacterId: characterId ?? null });
}

export function applySessionCharacterMap<T extends { id: string; activeCharacterId?: string | null }>(
  sessions: T[],
  map: Record<string, string | null> | undefined
): T[] {
  if (!map) return sessions;
  return sessions.map((session) => session.activeCharacterId !== undefined ? session : ({
    ...session,
    activeCharacterId: Object.prototype.hasOwnProperty.call(map, session.id)
      ? map[session.id] ?? null
      : null,
  }));
}
