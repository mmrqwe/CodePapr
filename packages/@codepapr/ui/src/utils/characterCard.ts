import {
  type CharacterProfile,
  type TtsPlaybackMode,
  type VoiceConfig,
  createCharacterId,
  resolveCharacterInteractionMode,
} from './characterTypes';

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_AVATAR_PX = 512;

const CHARACTER_KEYWORDS = new Set(['chara', 'ccv3', 'character', 'character_card']);

export type PngTextChunk = { keyword: string; text: string };

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isPngBytes(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_SIGNATURE.length) return false;
  return bytesEqual(bytes.subarray(0, PNG_SIGNATURE.length), PNG_SIGNATURE);
}

// The native library caps JSON at 50 MB. Desktop exports carry two base64
// copies of that payload plus the PNG avatar. Bound compressed output as well.
const MAX_PAYLOAD_BYTES = 4 * Math.ceil(50_000_000 / 3);
const MAX_TEXT_BYTES = MAX_PAYLOAD_BYTES * 2;
const MAX_FILE_BYTES = MAX_TEXT_BYTES + 8 * 1024 * 1024 + 1024;

function decodePngText(bytes: Uint8Array): string {
  // Many card writers use raw UTF-8 in tEXt. Retain the Latin-1 fallback
  // for legacy names, and decode ASCII base64 without a JS string per byte.
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('latin1').decode(bytes);
  }
}

async function inflateText(data: Uint8Array, limit: number): Promise<string | null> {
  if (typeof DecompressionStream === 'undefined') return null;
  for (const format of ['deflate', 'deflate-raw'] as const) {
    try {
      const reader = new Blob([data as BlobPart]).stream().pipeThrough(
        new DecompressionStream(format)
      ).getReader();
      const decoder = new TextDecoder();
      let bytes = 0;
      let text = '';
      while (true) {
        const result = await reader.read();
        if (result.done) return text + decoder.decode();
        bytes += result.value.byteLength;
        if (bytes > limit) {
          await reader.cancel();
          return null;
        }
        text += decoder.decode(result.value, { stream: true });
      }
    } catch {
      // Retry raw deflate for exporters omitting the zlib wrapper.
    }
  }
  return null;
}

async function decodePngTextChunks(buffer: ArrayBuffer): Promise<PngTextChunk[]> {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const results: PngTextChunk[] = [];
  let remaining = MAX_TEXT_BYTES;
  let offset = PNG_SIGNATURE.length;
  while (offset + 12 <= bytes.length && remaining > 0) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const dataStart = offset + 8;
    offset = dataStart + length + 4;
    if (offset > bytes.length || type === 'IEND') break;
    if (type !== 'tEXt' && type !== 'iTXt') continue;
    const data = bytes.subarray(dataStart, dataStart + length);
    const sep = data.subarray(0, 80).indexOf(0);
    if (sep < 1) continue;
    const keyword = String.fromCharCode(...data.subarray(0, sep)).trim().toLowerCase();
    if (!CHARACTER_KEYWORDS.has(keyword)) continue;
    let payload = data.subarray(sep + 1);
    let compressed = false;
    if (type === 'iTXt') {
      if ((payload[0] !== 0 && payload[0] !== 1) || payload[1] !== 0) continue;
      compressed = payload[0] === 1;
      const langEnd = payload.indexOf(0, 2);
      if (langEnd < 0) continue;
      const translatedEnd = payload.indexOf(0, langEnd + 1);
      if (translatedEnd < 0) continue;
      payload = payload.subarray(translatedEnd + 1);
    }
    const limit = Math.min(remaining, MAX_PAYLOAD_BYTES);
    if (!compressed && payload.byteLength > limit) continue;
    const text = compressed ? await inflateText(payload, limit) : decodePngText(payload);
    if (!text) continue;
    remaining -= text.length;
    results.push({ keyword, text });
  }
  return results;
}

export function tryParseCardJson(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // try base64 decode
  }
  try {
    const stripped = trimmed.replace(/^data:[^,]+,/, '');
    const binary = atob(stripped);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const decoded = new TextDecoder('utf-8').decode(bytes);
    const parsed = JSON.parse(decoded.trim());
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

/** Prefer `ccv3` over older `chara` / leftover chunks. */
export function selectCharacterCardPayload(
  chunks: PngTextChunk[]
): Record<string, unknown> | null {
  for (const preferred of [true, false]) {
    for (const chunk of chunks) {
      if ((chunk.keyword === 'ccv3') !== preferred) continue;
      const raw = tryParseCardJson(chunk.text);
      if (raw && cardName(raw)) return raw;
    }
  }
  return null;
}

function cardName(raw: Record<string, unknown>): string {
  const data = raw.data as { name?: unknown } | undefined;
  return readString(data?.name).trim() || readString(raw.name).trim();
}

function readString(value: unknown): string {
  if (typeof value === 'string') return value;
  return '';
}

function uniqueStrings(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    if (typeof v === 'string' && v.trim() && !seen.has(v.trim())) {
      seen.add(v.trim());
      out.push(v.trim());
    }
  }
  return out;
}

export async function rasterImageFileToPngDataUrl(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, MAX_AVATAR_PX / Math.max(bitmap.width, bitmap.height, 1));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('无法把头像转成 PNG。');
    }
    ctx.drawImage(bitmap, 0, 0, width, height);
    return canvas.toDataURL('image/png');
  } finally {
    bitmap.close();
  }
}

export async function importCharacterCardFromFile(
  file: File,
  onAvatarError?: (error: unknown) => void,
): Promise<CharacterProfile> {
  if (file.size > MAX_FILE_BYTES) throw new Error('角色卡文件过大。');
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let raw: Record<string, unknown> | null = null;
  let avatarDataUrl: string | null = null;

  if (isPngBytes(bytes)) {
    const chunks = await decodePngTextChunks(buffer);
    raw = selectCharacterCardPayload(chunks);
    if (!raw) {
      throw new Error('PNG 中没有找到可解析的角色卡数据。');
    }
    try {
      avatarDataUrl = await rasterImageFileToPngDataUrl(file);
    } catch (error) {
      onAvatarError?.(error);
    }
  } else {
    const text = new TextDecoder('utf-8').decode(buffer);
    raw = tryParseCardJson(text);
    if (!raw) {
      throw new Error('角色卡文件不是有效的 PNG 内嵌 JSON 或 JSON 文本。');
    }
  }

  return normalizeCharacterCard(raw, avatarDataUrl);
}

type CardOptions = Pick<CharacterProfile, 'interactionMode' | 'showAvatar' | 'selectedGreetingIndex' | 'voice'>;

function readCardOptions(
  raw: Record<string, unknown>,
  data: Record<string, unknown>
): CardOptions {
  const options: CardOptions = { interactionMode: 'persona', selectedGreetingIndex: 0 };
  for (const ext of new Set([raw.extensions, data.extensions])) {
    if (!ext || typeof ext !== 'object' || Array.isArray(ext)) continue;
    const cp = (ext as Record<string, unknown>).codepapr;
    if (!cp || typeof cp !== 'object' || Array.isArray(cp)) continue;
    const { interactionMode, showAvatar, selectedGreetingIndex, voice } = cp as Record<string, unknown>;
    if (interactionMode === 'roleplay' || interactionMode === 'persona') options.interactionMode = interactionMode;
    if (typeof showAvatar === 'boolean') options.showAvatar = showAvatar;
    if (typeof selectedGreetingIndex === 'number' && Number.isSafeInteger(selectedGreetingIndex)) {
      options.selectedGreetingIndex = selectedGreetingIndex;
    }
    if (voice && typeof voice === 'object' && !Array.isArray(voice)) {
      options.voice = readCodepaprVoice(voice as Record<string, unknown>);
    }
  }
  return options;
}

const PLAYBACK_MODES: TtsPlaybackMode[] = ['whole', 'streamed-pipeline', 'streamed-pcm', 'ws-batch'];
const REFERENCE_LANGUAGES = new Set(['all_zh', 'all_yue', 'en', 'all_ja', 'all_ko', 'zh', 'ja', 'auto']);

function readCodepaprVoice(v: Record<string, unknown>): VoiceConfig {
  const speed = typeof v.speed === 'number' ? Math.min(2, Math.max(0.5, v.speed)) : 1;
  const sampleSteps =
    typeof v.sampleSteps === 'number' ? Math.min(32, Math.max(4, Math.round(v.sampleSteps))) : 8;
  const sentencesPerChunk =
    typeof v.sentencesPerChunk === 'number'
      ? Math.min(5, Math.max(1, Math.round(v.sentencesPerChunk)))
      : 3;
  const config: VoiceConfig = {
    // Voice must be re-armed locally: reference audio / model paths never
    // travel with the card, so an imported card cannot synthesize as-is.
    enabled: false,
    engine: 'gpt-sovits',
    speed,
    sampleSteps,
    sentencesPerChunk,
  };
  if (typeof v.playbackMode === 'string' && PLAYBACK_MODES.includes(v.playbackMode as TtsPlaybackMode)) {
    config.playbackMode = v.playbackMode as TtsPlaybackMode;
  }
  if (typeof v.textLanguage === 'string' && REFERENCE_LANGUAGES.has(v.textLanguage)) {
    config.textLanguage = v.textLanguage;
  }
  if (
    typeof v.referenceTextLanguage === 'string' &&
    REFERENCE_LANGUAGES.has(v.referenceTextLanguage)
  ) {
    config.referenceTextLanguage = v.referenceTextLanguage;
  }
  if (typeof v.trainingLanguage === 'string' && REFERENCE_LANGUAGES.has(v.trainingLanguage)) {
    config.trainingLanguage = v.trainingLanguage;
  }
  return config;
}

/** Portable subset of the voice config — never includes local file paths. */
export function buildPortableVoiceExtension(voice: VoiceConfig | undefined): Record<string, unknown> | undefined {
  if (!voice) return undefined;
  return {
    speed: voice.speed,
    sampleSteps: voice.sampleSteps ?? 8,
    sentencesPerChunk: voice.sentencesPerChunk ?? 3,
    playbackMode: voice.playbackMode ?? 'ws-batch',
    textLanguage: voice.textLanguage,
    referenceTextLanguage: voice.referenceTextLanguage,
    trainingLanguage: voice.trainingLanguage,
  };
}

export function normalizeCharacterCard(
  raw: Record<string, unknown>,
  avatarDataUrl: string | null
): CharacterProfile {
  const data =
    raw.data && typeof raw.data === 'object'
      ? (raw.data as Record<string, unknown>)
      : raw;
  const name = cardName(raw);
  if (!name) {
    throw new Error('角色卡缺少 name 字段。');
  }
  const options = readCardOptions(raw, data);
  const greetings = data.alternate_greetings ?? data.alternateGreetings;
  const alternateGreetings = uniqueStrings(greetings);
  const selected = Array.isArray(greetings) ? greetings[(options.selectedGreetingIndex ?? 0) - 1] : null;
  const now = new Date().toISOString();
  const isV3 =
    raw.spec === 'chara_card_v3' ||
    raw.spec_version === '3.0' ||
    raw.spec_version === '3.0.0';
  return {
    id: createCharacterId(),
    name,
    avatarDataUrl,
    ...options,
    description: readString(data.description),
    personality: readString(data.personality),
    scenario: readString(data.scenario),
    firstMessage: readString(data.first_mes || data.firstMessage || data.first_message),
    alternateGreetings,
    selectedGreetingIndex: alternateGreetings.indexOf(readString(selected).trim()) + 1,
    exampleMessages: readString(data.mes_example || data.exampleMessages || data.example_messages),
    systemPrompt: readString(data.system_prompt || data.systemPrompt),
    postHistoryInstructions: readString(
      data.post_history_instructions || data.postHistoryInstructions
    ),
    tags: uniqueStrings(data.tags),
    creator: readString(data.creator),
    characterVersion: readString(data.character_version || data.characterVersion),
    source: isV3 ? 'chara-card-v3' : 'imported',
    createdAt: now,
    updatedAt: now,
  };
}

export function buildCharacterCardSpec(character: CharacterProfile): Record<string, unknown> {
  const portableVoice = buildPortableVoiceExtension(character.voice);
  return {
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      name: character.name,
      description: character.description,
      personality: character.personality,
      scenario: character.scenario,
      first_mes: character.firstMessage,
      alternate_greetings: character.alternateGreetings ?? [],
      mes_example: character.exampleMessages,
      system_prompt: character.systemPrompt,
      post_history_instructions: character.postHistoryInstructions,
      creator: character.creator,
      character_version: character.characterVersion,
      tags: character.tags,
      extensions: {
        codepapr: {
          interactionMode: resolveCharacterInteractionMode(character),
          ...(character.showAvatar === false ? { showAvatar: false } : {}),
          ...(character.selectedGreetingIndex ? { selectedGreetingIndex: character.selectedGreetingIndex } : {}),
          ...(portableVoice ? { voice: portableVoice } : {}),
        },
      },
    },
  };
}

export function dataUrlToBlob(dataUrl: string): Blob | null {
  const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
  if (!match) return null;
  const mime = match[1] || 'application/octet-stream';
  const binary = atob(match[2]!);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}
