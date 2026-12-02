import { ToolRegistry } from '@codepapr/core';
import { afterEach, expect, it, vi } from 'vitest';
import { normalizeSettings } from '../store/internals/settingsNormalizer';
import { registerMediaTool, resolveMediaProvider } from './mediaTools';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const official = {
  id: 'official', name: 'Official fixture', apiMode: 'custom', apiFormat: 'response',
  apiKey: 'fixture-test', baseURL: 'https://api.openai.com/v1', model: 'test-model',
} as const;
const proxy = { ...official, id: 'proxy', apiKey: 'proxy-fixture', baseURL: 'https://proxy.example.invalid/v1' };

afterEach(() => {
  invoke.mockReset();
  vi.unstubAllGlobals();
});

it('advertises only available media operations and only in the ordinary Agent', () => {
  const adapter = { transcribeAudio: vi.fn() };
  const registry = new ToolRegistry();
  registerMediaTool(registry, '/fixture', 'ask', adapter);
  expect(registry.get('media')).toBeUndefined();
  registerMediaTool(registry, '/fixture', 'agent', adapter);
  expect(registry.get('media')?.parameters.properties.action).toEqual({ type: 'string', enum: ['transcribe_audio'] });
  expect(resolveMediaProvider(normalizeSettings({ modelProfiles: [proxy] } as never))).toBeNull();
  expect(resolveMediaProvider(normalizeSettings({ modelProfiles: [official], agentToolProfile: 'minimal' } as never))).toBeNull();
});

it('uses only the eligible profile credential and returns a durable image reference', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jAFsAAAAASUVORK5CYII=';
  const path = '.CodePapr/chat-images/abc-1.png';
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ data: [{ b64_json: png }] }));
  vi.stubGlobal('fetch', fetch);
  invoke.mockResolvedValueOnce({ path });
  const registry = new ToolRegistry();
  registerMediaTool(registry, '/fixture', 'agent', resolveMediaProvider(normalizeSettings({
    primaryProfileId: proxy.id, modelProfiles: [proxy, official],
  } as never)));

  await expect(registry.execute('media', { action: 'generate_image', prompt: 'Blue square' })).resolves.toEqual({
    kind: 'image', path, mediaType: 'image/png',
  });
  expect(fetch.mock.calls[0]?.[0]).toBe('https://api.openai.com/v1/images/generations');
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get('Authorization')).toBe('Bearer fixture-test');
  expect(invoke).toHaveBeenCalledExactlyOnceWith('save_chat_image', {
    workspacePath: '/fixture', mediaType: 'image/png', dataBase64: png,
  });
});

it('does not upload audio when the turn is cancelled during a native read', async () => {
  const transcribeAudio = vi.fn();
  const controller = new AbortController();
  invoke.mockImplementation(async () => {
    controller.abort();
    return { fileName: 'demo.mp3', mediaType: 'audio/mpeg', data: 'SUQz' };
  });
  const registry = new ToolRegistry();
  registerMediaTool(registry, '/fixture', 'agent', { transcribeAudio });

  await expect(registry.execute('media', { action: 'transcribe_audio', path: 'demo.mp3' }, { signal: controller.signal }))
    .rejects.toMatchObject({ name: 'AbortError' });
  expect(transcribeAudio).not.toHaveBeenCalled();
});
