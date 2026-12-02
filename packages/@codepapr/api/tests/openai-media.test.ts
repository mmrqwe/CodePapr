import { describe, expect, it, vi } from 'vitest';
import { OpenAIMediaProvider } from '../src/media/OpenAIMediaProvider';

const API_KEY = 'sk-media-test-key';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXMgAAAAASUVORK5CYII=';
const MP3_BYTES = Uint8Array.of(0x49, 0x44, 0x33, 0x04, 0x00);

describe('OpenAIMediaProvider', () => {
  it('generates one low-quality PNG from inline data at the official endpoint', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [{ b64_json: PNG }] }));
    const media = new OpenAIMediaProvider({ apiKey: API_KEY, fetchFn });

    const image = await media.generateImage('A paper kite');

    expect(image.type).toBe('image/png');
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(
      Uint8Array.from(atob(PNG), (character) => character.charCodeAt(0))
    );
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('https://api.openai.com/v1/images/generations');
    expect(init).toMatchObject({
      method: 'POST',
      headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
      credentials: 'omit',
      redirect: 'error',
      maxRedirections: 0,
    });
    expect(JSON.parse(init!.body as string)).toEqual({
      model: 'gpt-image-2.6-flare',
      prompt: 'A paper kite',
      n: 1,
      size: '1024x1024',
      quality: 'low',
      output_format: 'png',
    });
    expect(JSON.stringify(media)).not.toContain(API_KEY);
  });

  it('rejects a URL-only image response without fetching the URL', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      data: [{ url: 'https://example.test/image.png' }],
    }));
    const media = new OpenAIMediaProvider({ apiKey: API_KEY, fetchFn });

    await expect(media.generateImage('A paper kite')).rejects.toThrow('requested media data');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('requests MP3 speech and returns a playable MIME type', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(MP3_BYTES, {
      headers: { 'Content-Type': 'application/octet-stream' },
    }));
    const media = new OpenAIMediaProvider({ apiKey: API_KEY, fetchFn });

    const speech = await media.synthesizeSpeech('Hello');

    expect(speech.type).toBe('audio/mpeg');
    expect(new Uint8Array(await speech.arrayBuffer())).toEqual(MP3_BYTES);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('https://api.openai.com/v1/audio/speech');
    expect(JSON.parse(init!.body as string)).toEqual({
      model: 'gpt-4o-mini-tts', input: 'Hello', voice: 'alloy', response_format: 'mp3',
    });
  });

  it('uploads the original named file with a standard multipart boundary', async () => {
    const file = new File([MP3_BYTES], 'sample.mp3', { type: 'audio/mpeg' });
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      expect(url).toBe('https://api.openai.com/v1/audio/transcriptions');
      expect(new Headers(init?.headers).has('content-type')).toBe(false);
      const request = new Request(url, init);
      expect(request.headers.get('content-type')).toMatch(/^multipart\/form-data; boundary=/);
      const form = await request.formData();
      expect(form.get('model')).toBe('gpt-transcribe');
      const uploaded = form.get('file') as File;
      expect(uploaded.name).toBe('sample.mp3');
      expect(uploaded.type).toBe('audio/mpeg');
      expect(new Uint8Array(await uploaded.arrayBuffer())).toEqual(MP3_BYTES);
      return Response.json({ text: 'This is the transcript.' });
    });
    const media = new OpenAIMediaProvider({ apiKey: API_KEY, fetchFn });

    await expect(media.transcribeAudio(file)).resolves.toBe('This is the transcript.');
  });

  it('reports HTTP status without returning a credential or provider body', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(`Rejected ${API_KEY}`, { status: 401 }));
    const media = new OpenAIMediaProvider({ apiKey: API_KEY, fetchFn });

    await expect(media.synthesizeSpeech('Hello')).rejects.toMatchObject({
      status: 401,
      message: 'OpenAI /audio/speech: request failed (HTTP 401)',
      responseBody: undefined,
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each([404, 410])('falls back to verified MP3 when legacy speech returns HTTP %s', async (status) => {
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status }))
      .mockResolvedValueOnce(Response.json({
        choices: [{
          finish_reason: 'stop',
          message: { audio: { data: btoa('ID3\u0004\u0000'), transcript: 'Blue square' } },
        }],
      }));
    const media = new OpenAIMediaProvider({ apiKey: API_KEY, fetchFn });

    const speech = await media.synthesizeSpeech('Blue square.');

    expect(speech.type).toBe('audio/mpeg');
    expect(new Uint8Array(await speech.arrayBuffer())).toEqual(MP3_BYTES);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn.mock.calls[0]![0]).toBe('https://api.openai.com/v1/audio/speech');
    const [url, init] = fetchFn.mock.calls[1]!;
    expect(url).toBe('https://api.openai.com/v1/chat/completions');
    expect(init).toMatchObject({
      headers: { Authorization: 'Bearer sk-media-test-key', 'Content-Type': 'application/json' },
      redirect: 'error',
      maxRedirections: 0,
    });
    expect(JSON.parse(init!.body as string)).toEqual({
      model: 'gpt-audio-1.5',
      modalities: ['text', 'audio'],
      audio: { voice: 'alloy', format: 'mp3' },
      messages: [
        { role: 'system', content: 'Read the user message aloud verbatim. Speak only the text of that message.' },
        { role: 'user', content: 'Blue square.' },
      ],
      store: false,
    });
  });

  it.each([403, 429, 500])('does not fall back when legacy speech returns HTTP %s', async (status) => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status }));
    const media = new OpenAIMediaProvider({ apiKey: API_KEY, fetchFn });

    await expect(media.synthesizeSpeech('Blue square.')).rejects.toMatchObject({ status });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each([
    { text: 'Blue square.', finishReason: 'length', transcript: 'Blue square.' },
    { text: 'Blue square.', finishReason: 'stop', transcript: 'A blue square.' },
    { text: 'Blue square.', finishReason: 'stop', transcript: undefined },
    { text: 'Turn to -5.', finishReason: 'stop', transcript: 'Turn to 5.' },
  ])('rejects incomplete or mismatched fallback audio (%j)', async ({ text, finishReason, transcript }) => {
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 410 }))
      .mockResolvedValueOnce(Response.json({
        choices: [{
          finish_reason: finishReason,
          message: { audio: { data: btoa('ID3\u0004\u0000'), transcript } },
        }],
      }));
    const media = new OpenAIMediaProvider({ apiKey: API_KEY, fetchFn });

    await expect(media.synthesizeSpeech(text)).rejects.toThrow('requested media data');
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('avoids dispatch when the user cancelled and cancels an in-flight request', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(() => new Promise(() => undefined));
    const media = new OpenAIMediaProvider({ apiKey: API_KEY, fetchFn });
    const controller = new AbortController();
    const request = media.generateImage('A kite', controller.signal);
    const cancelled = expect(request).rejects.toMatchObject({ name: 'AbortError' });

    controller.abort(new Error(API_KEY));

    await cancelled;
    expect(fetchFn.mock.calls[0]![1]!.signal?.aborted).toBe(true);
    await expect(media.generateImage('A kite', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('bounds the response body read with the media timeout', async () => {
    vi.useFakeTimers();
    try {
      const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(new ReadableStream(), {
        headers: { 'Content-Type': 'audio/mpeg' },
      }));
      const media = new OpenAIMediaProvider({ apiKey: API_KEY, fetchFn, timeoutMs: 10 });
      const timedOut = expect(media.synthesizeSpeech('Hello')).rejects.toMatchObject({ name: 'TimeoutError' });

      await vi.advanceTimersByTimeAsync(10);

      await timedOut;
      expect(fetchFn.mock.calls[0]![1]!.signal?.aborted).toBe(true);
      expect(fetchFn).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
