import { crc32, deflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import {
  buildCharacterCardSpec,
  importCharacterCardFromFile,
  normalizeCharacterCard,
  selectCharacterCardPayload,
  tryParseCardJson,
} from './characterCard';
import { createEmptyCharacter } from './characterTypes';

describe('character card files', () => {
  function chunk(type: string, data: Buffer) {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4);
    const crc = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  }

  // A one-pixel PNG carrying the same text chunks as a desktop export.
  function png(...chunks: Buffer[]) {
    const bytes = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      chunk('IHDR', Buffer.from('00000001000000010802000000', 'hex')),
      ...chunks, chunk('IDAT', deflateSync(Buffer.alloc(4))), chunk('IEND', Buffer.alloc(0)),
    ]);
    return new File([new Uint8Array(bytes)], 'card.png');
  }

  it('round-trips a user-selected greeting and hidden avatar without exporting private fields', async () => {
    const card = {
      ...createEmptyCharacter(), name: '青竹', avatarPath: '/private/avatar.png', showAvatar: false,
      alternateGreetings: ['早安', '晚安'], selectedGreetingIndex: 2,
    };
    const json = JSON.stringify(buildCharacterCardSpec(card));
    expect(json).not.toContain(card.id);
    expect(json).not.toContain('/private/');
    const data = Buffer.from(json).toString('base64');
    const imported = await importCharacterCardFromFile(png(
      chunk('tEXt', Buffer.from('ccv3\0' + data)),
      chunk('tEXt', Buffer.from('chara\0' + data)),
    ));
    expect(imported).toMatchObject({ name: '青竹', showAvatar: false, selectedGreetingIndex: 2 });
    expect(imported.id).not.toBe(card.id);
  });

  it('can use an older valid payload when the preferred chunk is valid JSON but not a character', async () => {
    const imported = await importCharacterCardFromFile(png(
      chunk('tEXt', Buffer.from('ccv3\0{"data":{}}')),
      chunk('tEXt', Buffer.from('chara\0{"name":"候选卡片"}')),
    ));
    expect(imported.name).toBe('候选卡片');
  });

  it.each([['utf8', '若葉'], ['latin1', 'Zoë']] as const)('preserves %s text names', async (encoding, name) => {
    const payload = Buffer.from('chara\0' + JSON.stringify({ name }), encoding);
    const imported = await importCharacterCardFromFile(png(chunk('tEXt', payload)));
    expect(imported.name).toBe(name);
  });

  it('imports compressed international text and rejects incomplete metadata', async () => {
    const payload = Buffer.concat([Buffer.from('ccv3\0\x01\0zh\0\0'), deflateSync('{"name":"长风"}')]);
    await expect(importCharacterCardFromFile(png(chunk('iTXt', payload)))).resolves.toMatchObject({ name: '长风' });
    const damaged = Buffer.from('ccv3\0\0\0{"name":"missing separators"}');
    await expect(importCharacterCardFromFile(png(chunk('iTXt', damaged)))).rejects.toThrow();
  });

  it('keeps valid metadata but reports an undecodable portrait and rejects oversized files before allocation', async () => {
    const bitmap = vi.fn().mockRejectedValue(new Error('Image decode failed'));
    const warning = vi.fn();
    vi.stubGlobal('createImageBitmap', bitmap);
    try {
      const file = png(chunk('tEXt', Buffer.from('ccv3\0{"name":"Ada"}')));
      const card = await importCharacterCardFromFile(file, warning);
      expect(card).toMatchObject({ name: 'Ada', avatarDataUrl: null });
      expect(warning).toHaveBeenCalledWith(expect.objectContaining({ message: 'Image decode failed' }));
    } finally {
      vi.unstubAllGlobals();
    }
    const arrayBuffer = vi.fn();
    const huge = { size: 1_000_000_000, arrayBuffer } as unknown as File;
    await expect(importCharacterCardFromFile(huge)).rejects.toThrow();
    expect(arrayBuffer).not.toHaveBeenCalled();
  });

  it('imports JSON from another app without activating audio or adopting local paths and ids', async () => {
    const file = new File([JSON.stringify({
      id: 'existing', name: 'Guest', avatarPath: '/private/path',
      extensions: { codepapr: { selectedGreetingIndex: 7, voice: {
        enabled: true, referenceSamplePath: '/private/voice', referenceText: 'ignored', modelName: 'private',
      } } },
    })], 'card.json');
    const imported = await importCharacterCardFromFile(file);
    expect(imported.id).not.toBe('existing');
    expect(imported.selectedGreetingIndex).toBe(0);
    expect(imported.voice?.enabled).toBe(false);
    expect(JSON.stringify(imported)).not.toContain('private');
  });
});

describe('character card interactionMode round-trip', () => {
  it('imports missing extensions as persona', () => {
    const profile = normalizeCharacterCard({ name: 'Ada' }, null);
    expect(profile.interactionMode).toBe('persona');
  });

  it('imports codepapr.interactionMode from extensions', () => {
    const profile = normalizeCharacterCard(
      {
        spec: 'chara_card_v3',
        data: {
          name: 'Ada',
          extensions: { codepapr: { interactionMode: 'roleplay' } },
        },
      },
      null
    );
    expect(profile.interactionMode).toBe('roleplay');
  });

  it('exports interactionMode under extensions.codepapr', () => {
    const character = {
      ...createEmptyCharacter(),
      name: 'Ada',
      interactionMode: 'roleplay' as const,
    };
    const spec = buildCharacterCardSpec(character) as {
      data: { extensions: { codepapr: { interactionMode: string } } };
    };
    expect(spec.data.extensions.codepapr.interactionMode).toBe('roleplay');
  });
});

describe('selectCharacterCardPayload', () => {
  it('prefers ccv3 over an earlier chara chunk', () => {
    const chara = JSON.stringify({ spec: 'chara_card_v2', data: { name: 'V2' } });
    const ccv3 = JSON.stringify({ spec: 'chara_card_v3', data: { name: 'V3' } });
    const raw = selectCharacterCardPayload([
      { keyword: 'chara', text: chara },
      { keyword: 'ccv3', text: ccv3 },
    ]);
    expect(raw).toEqual({ spec: 'chara_card_v3', data: { name: 'V3' } });
  });

  it('decodes base64 chara payloads', () => {
    const json = JSON.stringify({ spec: 'chara_card_v3', data: { name: 'Ada' } });
    const encoded = btoa(json);
    expect(tryParseCardJson(encoded)).toEqual({ spec: 'chara_card_v3', data: { name: 'Ada' } });
    const raw = selectCharacterCardPayload([{ keyword: 'chara', text: encoded }]);
    expect(raw).toEqual({ spec: 'chara_card_v3', data: { name: 'Ada' } });
  });

  it('imports alternate_greetings', () => {
    const profile = normalizeCharacterCard(
      {
        spec: 'chara_card_v3',
        data: {
          name: 'Ada',
          first_mes: 'Hi.',
          alternate_greetings: ['Yo.', 'Hey.'],
        },
      },
      null
    );
    expect(profile.firstMessage).toBe('Hi.');
    expect(profile.alternateGreetings).toEqual(['Yo.', 'Hey.']);
  });

  it('exports alternate_greetings', () => {
    const spec = buildCharacterCardSpec({
      ...createEmptyCharacter(),
      name: 'Ada',
      firstMessage: 'Hi.',
      alternateGreetings: ['Yo.'],
    }) as { data: { alternate_greetings: string[] } };
    expect(spec.data.alternate_greetings).toEqual(['Yo.']);
  });

  it('exports portable voice params without local paths, and imports them back', () => {
    const spec = buildCharacterCardSpec({
      ...createEmptyCharacter(),
      name: 'Ada',
      voice: {
        enabled: true,
        engine: 'gpt-sovits',
        speed: 1.2,
        sampleSteps: 16,
        sentencesPerChunk: 5,
        playbackMode: 'streamed-pipeline',
        textLanguage: 'en',
        referenceTextLanguage: 'all_ja',
        referenceSamplePath: '/home/me/.codepapr/voices/ada_ref.wav',
        fineTunedModelPath: '/home/me/.codepapr/voices/ada/model.pth',
      },
    }) as { data: { extensions: { codepapr: { voice: Record<string, unknown> } } } };
    const voice = spec.data.extensions.codepapr.voice;
    expect(voice.speed).toBe(1.2);
    expect(voice.sampleSteps).toBe(16);
    expect(voice.sentencesPerChunk).toBe(5);
    expect(voice.playbackMode).toBe('streamed-pipeline');
    expect(voice.textLanguage).toBe('en');
    expect(voice.referenceTextLanguage).toBe('all_ja');
    expect(JSON.stringify(spec)).not.toContain('/home/me');
    expect(JSON.stringify(spec)).not.toContain('referenceSamplePath');

    const profile = normalizeCharacterCard(spec as unknown as Record<string, unknown>, null);
    expect(profile.voice?.speed).toBe(1.2);
    expect(profile.voice?.playbackMode).toBe('streamed-pipeline');
    // Imported voice must stay disarmed until a local reference is set up.
    expect(profile.voice?.enabled).toBe(false);
    expect(profile.voice?.referenceSamplePath).toBeUndefined();
  });

  it('omits voice extension for characters without voice config', () => {
    const spec = buildCharacterCardSpec({
      ...createEmptyCharacter(),
      name: 'Ada',
    }) as { data: { extensions: { codepapr: Record<string, unknown> } } };
    expect(spec.data.extensions.codepapr.voice).toBeUndefined();
  });
});
