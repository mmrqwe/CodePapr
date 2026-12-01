import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { hydrateCharacterAvatar, persistCharacterAvatar, stripAvatarDataUrl } from './characterAvatar';
import { createEmptyCharacter } from './characterTypes';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

describe('stripAvatarDataUrl', () => {
  it('keeps the path and drops the in-memory data URL', () => {
    const character = {
      ...createEmptyCharacter(),
      avatarDataUrl: 'data:image/png;base64,aaaa',
      avatarPath: '/tmp/avatars/char.png',
    };
    expect(stripAvatarDataUrl(character)).toEqual({
      ...character,
      avatarDataUrl: null,
    });
  });

  it('keeps the data URL when the avatar never made it to disk', () => {
    const character = {
      ...createEmptyCharacter(),
      avatarDataUrl: 'data:image/png;base64,aaaa',
    };
    expect(stripAvatarDataUrl(character).avatarDataUrl).toBe('data:image/png;base64,aaaa');
  });
});

describe('character avatar revisions', () => {
  const call = vi.mocked(invoke);

  beforeEach(() => call.mockReset());

  it('preserves an unreadable legacy reference through a metadata save', async () => {
    const original = { ...createEmptyCharacter(), avatarPath: '/fixture/avatars/legacy.png' };
    call.mockRejectedValueOnce(new Error('temporary read failure'));
    const hydrated = await hydrateCharacterAvatar(original);
    const saved = await persistCharacterAvatar({ ...hydrated, name: 'Renamed' });

    expect(stripAvatarDataUrl(saved)).toMatchObject({ name: 'Renamed', avatarPath: original.avatarPath, avatarDataUrl: null });
    expect(call).toHaveBeenCalledExactlyOnceWith('read_character_avatar', { filePath: original.avatarPath });
  });

  it('preserves both an existing hydrated reference and an explicit reference clear without writing files', async () => {
    const original = {
      ...createEmptyCharacter(),
      avatarPath: '/fixture/avatars/by-content/original.png',
      avatarDataUrl: 'data:image/png;base64,aaaa',
    };
    expect(await persistCharacterAvatar(original)).toBe(original);
    const cleared = { ...original, avatarPath: undefined, avatarDataUrl: null };
    expect(await persistCharacterAvatar(cleared)).toBe(cleared);
    expect(call).not.toHaveBeenCalled();
  });

  it('keeps the new inline image as a durable fallback when staging fails', async () => {
    const replacement = { ...createEmptyCharacter(), avatarDataUrl: 'data:image/png;base64,bbbb' };
    call.mockRejectedValueOnce(new Error('disk unavailable'));
    const result = await persistCharacterAvatar(replacement);
    expect(stripAvatarDataUrl(result)).toEqual(replacement);
    expect(call).toHaveBeenCalledExactlyOnceWith('save_character_avatar', {
      characterId: replacement.id, dataUrl: replacement.avatarDataUrl,
    });
  });
});
