import { test, expect } from './fixtures';
import { tauriMockInitScript } from './tauriMock';

test('the Agent media tool uses the eligible profile and displays its results in chat', async ({ page }) => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jAFsAAAAASUVORK5CYII=';
  const imagePath = '.CodePapr/chat-images/abc-1.png';
  const speechPath = `.CodePapr/agent-media/${'a'.repeat(32)}.mp3`;
  await page.addInitScript(`${tauriMockInitScript}
    (() => {
      window.isTauri = true;
      const mock = window.__CODEPAPR_E2E__;
      mock.setHandler('list_background_processes', () => []);
      mock.setHandler('list_workspace_files', () => ({ root: '', entries: [], truncated: false }));
      window.__TAURI_INTERNALS__.convertFileSrc = (path) => 'data:image/png;base64,${png}#' + encodeURIComponent(path);
      const official = {
        id: 'official', name: 'OpenAI', apiMode: 'custom', apiFormat: 'response',
        baseURL: 'https://api.openai.com/v1', apiKey: 'placeholder-e2e',
        model: 'gpt-6-luna', maxTokens: 4096
      };
      const proxy = { ...official, id: 'proxy', name: 'Proxy', baseURL: 'https://proxy.example.test/v1', apiKey: 'proxy-only' };
      mock.setHandler('load_app_settings', () => ({ settingsJson: JSON.stringify({
        lang: 'en', modelProfiles: [proxy, official], primaryProfileId: 'proxy',
      }) }));
      let url, body, contentType;
      mock.setHandler('plugin:http|fetch', ({ clientConfig }) => {
        const headers = new Map(clientConfig.headers);
        url = clientConfig.url;
        contentType = 'application/json';
        if (!url.startsWith('https://api.openai.com/v1/') || headers.get('authorization') !== 'Bearer placeholder-e2e') {
          throw new Error('Unexpected media credentials or endpoint');
        }
        if (url.endsWith('/images/generations')) {
          body = JSON.stringify({ data: [{ b64_json: '${png}' }] });
        } else if (url.endsWith('/audio/transcriptions') && headers.get('content-type').startsWith('multipart/form-data;')) {
          body = JSON.stringify({ text: 'Blue square.' });
        } else if (url.endsWith('/audio/speech')) {
          body = 'ID3';
          contentType = 'audio/mpeg';
        } else {
          throw new Error('Unexpected media request');
        }
        return 9;
      });
      mock.setHandler('plugin:http|fetch_send', () => ({ status: 200, statusText: 'OK', url, headers: [['content-type', contentType]], rid: 10 }));
      mock.setHandler('plugin:http|fetch_read_body', () => {
        if (!body) return [1];
        const bytes = [...new TextEncoder().encode(body), 0];
        body = undefined;
        return bytes;
      });
      mock.setHandler('save_chat_image', ({ mediaType, dataBase64 }) => {
        if (mediaType !== 'image/png' || dataBase64 !== '${png}') throw new Error('Unexpected image');
        return { path: '${imagePath}' };
      });
      mock.setHandler('save_agent_audio', ({ data }) => {
        if (data !== 'SUQz') throw new Error('Unexpected speech');
        return '${speechPath}';
      });
      mock.setHandler('read_agent_audio', ({ relativePath }) => {
        if (relativePath !== 'sample.mp3' && relativePath !== '${speechPath}') throw new Error('Unexpected audio path');
        return { fileName: 'sample.mp3', mediaType: 'audio/mpeg', data: 'SUQz' };
      });
    })();
  `);

  await page.goto('/');
  await expect(page.getByRole('button', { name: /New Session/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'OpenAI Media' })).toHaveCount(0);

  await page.evaluate(async () => {
    const storeModule = '/src/store/agentStore.ts';
    const factoryModule = '/src/store/internals/agentFactory.ts';
    const { useAgentStore } = await import(storeModule);
    const { buildAgentSessionParts } = await import(factoryModule);
    const workspacePath = '/tmp/media-fixture';
    const id = 'media-fixture';
    const settings = useAgentStore.getState().settings;
    const { toolRegistry } = buildAgentSessionParts(settings, id, workspacePath);
    const requests = [
      { action: 'generate_image', prompt: 'A blue square' },
      { action: 'transcribe_audio', path: 'sample.mp3' },
      { action: 'synthesize_speech', text: 'A blue square' },
    ];
    const invocations = [];
    for (const args of requests) {
      invocations.push({
        id: args.action, name: 'media', arguments: args, status: 'success',
        output: JSON.stringify(await toolRegistry.execute('media', args)),
      });
    }
    const messages = [{ id: 'result', role: 'assistant', content: 'Media results', timestamp: 1, toolInvocations: invocations }];
    useAgentStore.setState({
      workspacePath, activeSessionId: id, messages, sessionMessages: { [id]: messages },
      sessions: [{ id, name: 'Media fixture', model: settings.model, provider: settings.provider, createdAt: 1, updatedAt: 1 }],
    });
  });

  await expect(page.getByRole('img', { name: 'Generated image' })).toHaveAttribute('src', /abc-1\.png$/);
  await page.getByText('Transcription', { exact: true }).click();
  await expect(page.getByText('Blue square.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Load audio' }).click();
  await expect(page.locator('audio[aria-label="AI-generated speech"]')).toHaveAttribute('src', 'data:audio/mpeg;base64,SUQz');
});
