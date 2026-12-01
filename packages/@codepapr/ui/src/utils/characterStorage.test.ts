import { describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { loadCharactersSnapshot, parseCharactersStateJson, saveCharactersState } from './characterStorage';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

describe('parseCharactersStateJson', () => {
  it('treats missing JSON as a genuine empty library', () => {
    expect(parseCharactersStateJson(null)).toEqual({
      version: 1,
      activeCharacterId: null,
      characters: [],
    });
  });

  it('loads a valid blob', () => {
    const parsed = parseCharactersStateJson(
      JSON.stringify({
        version: 1,
        activeCharacterId: 'char_1',
        characters: [{ id: 'char_1', name: 'Ada', tags: ['x'] }],
      })
    );
    expect(parsed.activeCharacterId).toBe('char_1');
    expect(parsed.characters).toHaveLength(1);
    expect(parsed.characters[0]?.name).toBe('Ada');
    expect(parsed.characters[0]?.tags).toEqual(['x']);
  });

  it('fills missing tags so the modal cannot crash on .join', () => {
    const parsed = parseCharactersStateJson(
      JSON.stringify({
        characters: [{ id: 'char_1', name: 'Ada' }],
      })
    );
    expect(parsed.characters[0]?.tags).toEqual([]);
  });

  it('throws on corrupt JSON instead of returning empty', () => {
    expect(() => parseCharactersStateJson('{not json')).toThrow(/损坏/);
  });

  it('throws when characters is not an array', () => {
    expect(() => parseCharactersStateJson(JSON.stringify({ characters: 'nope' }))).toThrow(
      /characters/
    );
  });

  it('throws when every entry is unreadable', () => {
    expect(() => parseCharactersStateJson(JSON.stringify({ characters: [{}, 1, null] }))).toThrow(
      /全部无法解析/
    );
  });

  it('requires a complete unique role inventory for activity reconciliation', () => {
    const first = { id: 'first', name: 'First' };
    const partial = JSON.stringify({ characters: [first, {}] });
    expect(parseCharactersStateJson(partial).characters.map(({ id }) => id)).toEqual(['first']);

    const strict = { requireComplete: true };
    expect(parseCharactersStateJson(null, strict).characters).toEqual([]);
    expect(parseCharactersStateJson('{"characters":[]}', strict).characters).toEqual([]);
    expect(parseCharactersStateJson(JSON.stringify({ characters: [first] }), strict).characters[0]?.id).toBe('first');
    for (const json of ['', '{}', partial, JSON.stringify({ characters: [first, { id: ' first ' }] })]) {
      expect(() => parseCharactersStateJson(json, strict)).toThrow();
    }
  });
});

describe('role storage revisions', () => {
  it('requires the previous revision for save and accepts an advanced acknowledgement', async () => {
    const call = vi.mocked(invoke);
    call.mockResolvedValueOnce({ dbPath: '', charactersJson: null, revision: 0 });
    const { state, revision } = await loadCharactersSnapshot({ requireComplete: true });
    expect(revision).toBe(0);
    expect(state.characters).toEqual([]);

    call.mockResolvedValueOnce({ dbPath: '', charactersJson: JSON.stringify(state), revision: 42 });
    await expect(saveCharactersState(state, revision)).resolves.toBe(42);
    expect(call).toHaveBeenLastCalledWith('save_app_characters', { charactersJson: JSON.stringify(state), expectedRevision: 0 });
    call.mockResolvedValueOnce({ dbPath: '', charactersJson: JSON.stringify(state), revision: 42 });
    await expect(saveCharactersState(state, 42)).rejects.toThrow(/新版本/);
  });

  it('rejects old transports and an existing row missing a positive revision', async () => {
    const call = vi.mocked(invoke);
    for (const revision of [undefined, -1, 0]) {
      call.mockResolvedValueOnce({ dbPath: '', charactersJson: JSON.stringify({ characters: [] }), revision });
      await expect(loadCharactersSnapshot()).rejects.toThrow(/版本/);
    }
  });
});
