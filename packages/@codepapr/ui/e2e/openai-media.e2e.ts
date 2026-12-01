import { test, expect } from './fixtures';
import { tauriMockInitScript } from './tauriMock';

test('OpenAI media saves and attaches an image and inserts a transcription into the draft', async ({ page }) => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jAFsAAAAASUVORK5CYII=';
  await page.addInitScript(`${tauriMockInitScript}
    (() => {
      window.isTauri = true;
      const mock = window.__CODEPAPR_E2E__;
      const official = {
        id: 'official', name: 'OpenAI', apiMode: 'custom', apiFormat: 'response',
        baseURL: 'https://api.openai.com/v1', apiKey: 'placeholder-e2e',
        model: 'gpt-6-luna', maxTokens: 4096
      };
      const proxy = { ...official, id: 'proxy', name: 'Proxy', baseURL: 'https://proxy.example.test/v1' };
      mock.setHandler('load_app_settings', () => ({ settingsJson: JSON.stringify({
        lang: 'en', modelProfiles: [proxy, official], primaryProfileId: 'proxy',
      }) }));
      let url, body;
      mock.setHandler('plugin:http|fetch', ({ clientConfig }) => {
        const headers = new Map(clientConfig.headers);
        url = clientConfig.url;
        if (!url.startsWith('https://api.openai.com/v1/') || headers.get('authorization') !== 'Bearer placeholder-e2e') {
          throw new Error('Unexpected OpenAI credentials or endpoint');
        }
        if (url.endsWith('/images/generations')) {
          body = { data: [{ b64_json: '${png}' }] };
        } else if (url.endsWith('/audio/transcriptions') && headers.get('content-type').startsWith('multipart/form-data;')) {
          body = { text: 'Blue square.' };
        } else {
          throw new Error('Unexpected media request');
        }
        return 9;
      });
      mock.setHandler('plugin:http|fetch_send', () => ({
        status: 200, statusText: 'OK', url, headers: [['content-type', 'application/json']], rid: 10,
      }));
      mock.setHandler('plugin:http|fetch_read_body', () => {
        if (!body) return [1];
        const bytes = [...new TextEncoder().encode(JSON.stringify(body)), 0];
        body = undefined;
        return bytes;
      });
      mock.setHandler('export_media_file', ({ kind, content }) => {
        if (kind !== 'image' || content !== '${png}') throw new Error('Unexpected save payload');
        return true;
      });
    })();
  `);

  await page.goto('/');
  const media = page.getByRole('button', { name: 'OpenAI Media' });
  await media.click();
  const dialog = page.getByRole('dialog', { name: 'OpenAI Media' });
  await dialog.getByLabel('Image description').fill('A blue square');
  await dialog.getByRole('button', { name: 'Generate image' }).click();
  await expect(dialog.getByRole('img', { name: 'Generated image' })).toHaveAttribute('src', `data:image/png;base64,${png}`);
  await dialog.getByRole('button', { name: 'Save file' }).click();
  await expect(dialog.getByRole('status')).toHaveText('File saved');
  await dialog.getByRole('button', { name: 'Attach to chat' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('img', { name: 'pending' })).toBeVisible();

  await media.click();
  await dialog.getByRole('button', { name: 'Transcription' }).click();
  await dialog.getByLabel('Audio file').setInputFiles({
    name: 'sample.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('ID3 mocked audio'),
  });
  await dialog.getByRole('button', { name: 'Transcribe audio' }).click();
  await dialog.getByRole('button', { name: 'Insert into draft' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('textarea').last()).toHaveValue('Blue square.');
});
