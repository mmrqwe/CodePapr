import { getGlobalFetchFn, ProviderRequestError } from '../providers/ILLMProvider';
import type { MediaProvider } from './MediaProvider';

const OPENAI_API_BASE = 'https://api.openai.com/v1';
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_AUDIO_BYTES = 25_000_000;
const MAX_SPEECH_CHARS = 4_096;
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const READ_VERBATIM = 'Read the user message aloud verbatim. Speak only the text of that message.';

export const OPENAI_MEDIA_MODELS = {
  image: 'gpt-image-2.6-flare',
  speech: 'gpt-4o-mini-tts',
  speechFallback: 'gpt-audio-1.5',
  transcription: 'gpt-transcribe',
} as const;

export interface OpenAIMediaProviderOptions {
  apiKey: string;
  fetchFn?: typeof globalThis.fetch;
  timeoutMs?: number;
}

function decodeInlineMedia(value: unknown): Uint8Array<ArrayBuffer> {
  if (typeof value !== 'string' || !value) throw new Error('Missing inline media data');
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
}

function normalizeTranscript(text: string): string {
  return text.normalize('NFC').toLowerCase().trim().replace(/\s+/g, ' ').replace(/[.!?。！？]+$/u, '');
}

/** Desktop media requests use the official OpenAI API, independent of the chat provider. */
export class OpenAIMediaProvider implements MediaProvider {
  readonly #apiKey: string;
  private readonly fetchFn?: typeof globalThis.fetch;
  private readonly timeoutMs: number;

  constructor({ apiKey, fetchFn, timeoutMs = DEFAULT_TIMEOUT_MS }: OpenAIMediaProviderOptions) {
    this.#apiKey = apiKey.trim();
    if (!this.#apiKey) throw new Error('An OpenAI API key is required');
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('A positive media timeout is required');
    this.fetchFn = fetchFn;
    this.timeoutMs = timeoutMs;
  }

  async generateImage(prompt: string, signal?: AbortSignal): Promise<Blob> {
    if (!prompt.trim()) throw new Error('An image prompt is required');
    const body = JSON.stringify({
      model: OPENAI_MEDIA_MODELS.image,
      prompt,
      n: 1,
      size: '1024x1024',
      quality: 'low',
      output_format: 'png',
    });
    return this.post('/images/generations', body, async (response) => {
      // GPT Image returns b64_json by default. No second URL or request is needed.
      const result = await response.json() as { data?: Array<{ b64_json?: unknown }> } | null;
      const bytes = decodeInlineMedia(result?.data?.[0]?.b64_json);
      if (!PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) {
        throw new Error('Expected PNG image');
      }
      return new Blob([bytes], { type: 'image/png' });
    }, signal);
  }

  async synthesizeSpeech(text: string, signal?: AbortSignal): Promise<Blob> {
    if (!text.trim()) throw new Error('Text is required for speech synthesis');
    if ([...text].length > MAX_SPEECH_CHARS) throw new Error('Speech text exceeds 4096 characters');
    const body = JSON.stringify({
      model: OPENAI_MEDIA_MODELS.speech,
      input: text,
      voice: 'alloy',
      response_format: 'mp3',
    });
    try {
      return await this.post('/audio/speech', body, async (response) => {
        const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
        if (contentType && !['audio/mpeg', 'audio/mp3', 'application/octet-stream'].includes(contentType)) {
          void response.body?.cancel().catch(() => undefined);
          throw new Error('Expected MP3 audio');
        }
        const audio = await response.blob();
        if (audio.size === 0) throw new Error('Expected MP3 audio');
        return audio.type === 'audio/mpeg' ? audio : new Blob([audio], { type: 'audio/mpeg' });
      }, signal);
    } catch (error) {
      if (!(error instanceof ProviderRequestError) || (error.status !== 404 && error.status !== 410)) {
        throw error;
      }
    }

    const fallback = JSON.stringify({
      model: OPENAI_MEDIA_MODELS.speechFallback,
      modalities: ['text', 'audio'],
      audio: { voice: 'alloy', format: 'mp3' },
      messages: [
        { role: 'system', content: READ_VERBATIM },
        { role: 'user', content: text },
      ],
      store: false,
    });
    return this.post('/chat/completions', fallback, async (response) => {
      const result = await response.json() as {
        choices?: Array<{
          finish_reason?: string;
          message?: { audio?: { data?: unknown; transcript?: unknown } };
        }>;
      } | null;
      const choice = result?.choices?.[0];
      if (choice?.finish_reason !== 'stop') {
        throw new Error('Incomplete speech response');
      }
      const transcript = choice.message?.audio?.transcript;
      const expected = normalizeTranscript(text);
      if (!expected || typeof transcript !== 'string' || normalizeTranscript(transcript) !== expected) {
        throw new Error('Could not verify the speech transcript');
      }
      const bytes = decodeInlineMedia(choice?.message?.audio?.data);
      const hasId3 = bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33;
      const hasFrame = bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
      if (!hasId3 && !hasFrame) throw new Error('Expected MP3 audio');
      return new Blob([bytes], { type: 'audio/mpeg' });
    }, signal);
  }

  async transcribeAudio(file: File, signal?: AbortSignal): Promise<string> {
    if (file.size === 0) throw new Error('An audio file is required');
    if (file.size > MAX_AUDIO_BYTES) throw new Error('The audio file exceeds 25 MB');
    const body = new FormData();
    body.set('model', OPENAI_MEDIA_MODELS.transcription);
    body.set('file', file);
    return this.post('/audio/transcriptions', body, async (response) => {
      const result = await response.json() as { text?: unknown } | null;
      if (typeof result?.text !== 'string') throw new Error('Missing transcription text');
      return result.text;
    }, signal);
  }

  private async post<T>(
    endpoint: '/images/generations' | '/audio/speech' | '/audio/transcriptions' | '/chat/completions',
    body: string | FormData,
    read: (response: Response) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const controller = new AbortController();
    const cancel = () => controller.abort(new DOMException('OpenAI media request cancelled', 'AbortError'));
    if (signal?.aborted) {
      cancel();
      throw controller.signal.reason;
    }
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => {
      controller.abort(new DOMException('OpenAI media request timed out', 'TimeoutError'));
    }, this.timeoutMs);
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });

    const url = `${OPENAI_API_BASE}${endpoint}`;
    const headers: Record<string, string> = { Authorization: `Bearer ${this.#apiKey}` };
    if (typeof body === 'string') headers['Content-Type'] = 'application/json';
    const init: RequestInit & { maxRedirections: number } = {
      method: 'POST',
      body,
      headers,
      credentials: 'omit',
      redirect: 'error',
      // The desktop's Tauri HTTP adapter uses this setting for native requests.
      maxRedirections: 0,
      signal: controller.signal,
    };
    const error = (message: string, status?: number) => new ProviderRequestError({
      provider: 'openai',
      message: `OpenAI ${endpoint}: ${message}`,
      status,
    });

    const send = async (): Promise<T> => {
      let response: Response;
      try {
        response = await (this.fetchFn ?? getGlobalFetchFn())(url, init);
      } catch {
        throw error('network request failed');
      }
      if (controller.signal.aborted) {
        void response.body?.cancel().catch(() => undefined);
        throw controller.signal.reason;
      }
      if (response.redirected || (response.url && response.url !== url)) {
        void response.body?.cancel().catch(() => undefined);
        throw error('unexpected redirect');
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw error(`request failed (HTTP ${response.status})`, response.status);
      }
      try {
        return await read(response);
      } catch {
        throw error('response did not contain the requested media data');
      }
    };

    try {
      return await Promise.race([send(), aborted]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }
}
