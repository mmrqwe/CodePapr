import { invoke } from '@tauri-apps/api/core';
import {
  type CharactersStateFile,
  normalizeLoadedCharacter,
} from './characterTypes';

interface AppCharactersResult {
  charactersJson: string | null;
  dbPath: string;
  revision: number;
}

interface CharacterReadOptions {
  /** Reconciliation needs a complete role inventory, including valid unique IDs. */
  requireComplete?: boolean;
}

export const CHARACTER_LIBRARY_CONFLICT = 'character-library-conflict';

const EMPTY_STATE: CharactersStateFile = {
  version: 1,
  activeCharacterId: null,
  characters: [],
};

/**
 * Parse the persisted characters blob.
 *
 * `null` / missing JSON means the key has never been written — that is a real
 * empty library. Corrupt JSON, a non-object root, or a `characters` value that
 * is not an array must throw so the store refuses to mark itself loaded and
 * cannot overwrite disk with `[]`.
 */
export function parseCharactersStateJson(
  charactersJson: string | null,
  { requireComplete = false }: CharacterReadOptions = {},
): CharactersStateFile {
  if (charactersJson === null || (!requireComplete && !charactersJson)) return { ...EMPTY_STATE };

  let parsed: unknown;
  try {
    parsed = JSON.parse(charactersJson);
  } catch {
    throw new Error('角色卡 JSON 损坏，拒绝加载以免覆盖已有数据。');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('角色卡 JSON 必须是对象，拒绝加载以免覆盖已有数据。');
  }

  const data = parsed as Partial<CharactersStateFile> & { characters?: unknown };
  if ((requireComplete || data.characters !== undefined) && !Array.isArray(data.characters)) {
    throw new Error('角色卡 characters 字段损坏，拒绝加载以免覆盖已有数据。');
  }

  const rawList = Array.isArray(data.characters) ? data.characters : [];
  const characters = rawList
    .map((entry) => normalizeLoadedCharacter(entry))
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  if (rawList.length > 0 && characters.length === 0) {
    throw new Error('角色卡条目全部无法解析，拒绝加载以免覆盖已有数据。');
  }
  if (requireComplete && (characters.length !== rawList.length
    || new Set(characters.map((character) => character.id)).size !== characters.length)) {
    throw new Error('角色卡标识缺失或重复，无法确认角色列表。');
  }

  return {
    version: 1,
    activeCharacterId: typeof data.activeCharacterId === 'string' ? data.activeCharacterId : null,
    characters,
  };
}

export async function loadCharactersSnapshot(
  options?: CharacterReadOptions,
): Promise<{ state: CharactersStateFile; revision: number }> {
  const result = await invoke<AppCharactersResult>('load_app_characters');
  if (!Number.isSafeInteger(result.revision) || result.revision < 0
    || (result.charactersJson !== null && typeof result.charactersJson !== 'string')
    || (result.charactersJson === null) !== (result.revision === 0)) {
    throw new Error('角色库版本无效，无法确认已存状态。');
  }
  return { state: parseCharactersStateJson(result.charactersJson, options), revision: result.revision };
}

export async function loadCharactersState(options?: CharacterReadOptions): Promise<CharactersStateFile> {
  return (await loadCharactersSnapshot(options)).state;
}

export async function saveCharactersState(state: CharactersStateFile, expectedRevision: number): Promise<number> {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error('角色库版本无效。');
  const result = await invoke<AppCharactersResult>('save_app_characters', {
    charactersJson: JSON.stringify(state),
    expectedRevision,
  });
  if (!Number.isSafeInteger(result.revision) || result.revision <= expectedRevision) {
    throw new Error('角色库保存未返回有效的新版本。');
  }
  return result.revision;
}
