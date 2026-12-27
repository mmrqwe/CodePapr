import { expect, test } from './fixtures';
import { tauriMockInitScript } from './tauriMock';
import { openReview } from './reviewFixture';
import { bootStreamingChat } from './streamingChat';

test('the real file drop and paste paths reject broken pictures and PDFs without losing the draft', async ({ page }) => {
  await openReview(page);
  const input = page.locator('textarea').last();
  await input.fill('Keep this draft');
  await input.evaluate(node => {
    const canvas = document.createElement('canvas');
    canvas.width = 5;
    canvas.height = 7;
    const png = Uint8Array.from(atob(canvas.toDataURL('image/png').split(',')[1]), c => c.charCodeAt(0));
    const files = new DataTransfer();
    files.items.add(new File([png], 'mislabelled.jpg', { type: 'image/jpeg' }));
    files.items.add(new File([png.slice(0, 16)], 'damaged.png', { type: 'image/png' }));
    files.items.add(new File(['%PDF-1.7\n%%EOF'], 'renamed.png', { type: 'image/png' }));
    files.items.add(new File(['%PDF-1.7\n%%EOF'], 'paper.pdf', { type: 'application/pdf' }));
    const event = new DragEvent('drop', { dataTransfer: files, bubbles: true, cancelable: true });
    if (node.dispatchEvent(event)) throw new Error('File drop was not consumed');
  });
  await expect(page.getByText(/Skipped 2 damaged/)).toBeVisible();
  await expect(page.getByText(/likely binary.*paper\.pdf/)).toBeVisible();
  const picture = page.getByRole('button', { name: 'Image × 1', exact: true });
  await expect(picture.locator('img')).toHaveAttribute('src', /^data:image\/png;base64,/);
  await expect(page.getByRole('button', { name: 'Image × 2', exact: true })).toHaveCount(0);
  await picture.click();
  const preview = page.getByRole('dialog', { name: 'Image preview' });
  await expect(preview.locator('img')).toHaveJSProperty('naturalWidth', 5);
  await page.keyboard.press('Escape');
  await expect(picture).toBeFocused();
  await input.evaluate(node => {
    const files = new DataTransfer();
    files.items.add(new File(['print(1)'], 'sample.py', { type: 'text/plain' }));
    files.items.add(new File([new Uint8Array([0, 0, 1, 2])], 'blob.bin'));
    node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: files, bubbles: true, cancelable: true }));
  });
  await expect(page.getByText('sample.py', { exact: true })).toHaveCount(1);
  await expect(page.getByText(/likely binary.*blob\.bin/)).toBeVisible();
  await expect(input).toHaveValue('Keep this draft');
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  expect((await page.pageErrors()).map(error => error.message)).toEqual([]);
});

for (const failSecond of [false, true]) {
  test(`sending two pictures reports only a confirmed save failure (second ${failSecond ? 'fails' : 'succeeds'})`, async ({ page }) => {
    await page.route('https://**/*', route => route.abort());
    await bootStreamingChat(page);
    await page.getByRole('button', { name: /New Session/ }).click();
    const png = await page.evaluate(fail => {
      const mock = window.__CODEPAPR_E2E__;
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      let writes = 0;
      let archived: unknown;
      mock.setHandler('save_chat_image', async () => {
        const index = ++writes;
        if (index === 2) {
          await pending;
          if (fail) throw new Error('Fixture disk full');
        }
        return { path: '.CodePapr/chat-images/' + index + '.png' };
      });
      mock.setHandler('save_message_batch', ({ messagesJson }: { messagesJson: string }) => {
        archived = JSON.parse(messagesJson).find((m: { role: string }) => m.role === 'user')?.images;
        return { revision: 'e'.repeat(64) };
      });
      mock.setHandler('fixture-images-release', () => release());
      mock.setHandler('fixture-images', () => ({ writes, archived }));
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 2;
      return canvas.toDataURL().split(',')[1];
    }, failSecond);
    const state = () => page.evaluate(() => window.__TAURI_INTERNALS__.invoke<{ writes: number; archived?: unknown }>('fixture-images'));
    const files = page.locator('input[type="file"][accept*=".ts"][accept*="image/"]');
    await files.setInputFiles(['one.png', 'two.png'].map(name => ({ name, mimeType: 'image/png', buffer: Buffer.from(png, 'base64') })));
    await expect(page.getByRole('button', { name: 'Image × 2', exact: true })).toBeVisible();
    const input = page.locator('.chat-input-box textarea');
    await input.fill('Read both pictures');
    await input.press('Enter');
    await expect.poll(async () => (await state()).writes).toBe(2);
    const warning = page.getByText(/^Images not saved/);
    await expect(warning).toHaveCount(0);
    await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('fixture-images-release'));
    await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('fixture-release'));
    await expect(page.getByText('Complete turn 1.', { exact: true })).toBeVisible();
    const paths = (failSecond ? [1] : [1, 2]).map(i => ({
      mediaType: 'image/png', data: '', path: '.CodePapr/chat-images/' + i + '.png',
    }));
    await expect.poll(state).toEqual({ writes: 2, archived: paths });
    if (failSecond) await expect(warning).toContainText('Images not saved (2)');
    else await expect(warning).toHaveCount(0);
    await page.getByRole('button', { name: 'Image preview 2', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Image preview' }).locator('img')).toHaveJSProperty('naturalWidth', 2);
    await page.keyboard.press('Escape');
    expect((await page.pageErrors()).map(error => error.message)).toEqual([]);
  });
}

test('a failed speech player in restored history can reload the asset without replaying the tool', async ({ page }) => {
  // Three MPEG-1 Layer III frames of silence. No microphone or playback.
  const frame = Buffer.alloc(417);
  frame.set([0xff, 0xfb, 0x90, 0]);
  const silence = Buffer.concat([frame, frame, frame]).toString('base64');
  await page.addInitScript(`${tauriMockInitScript}
    (() => {
      const mock = window.__CODEPAPR_E2E__;
      const path = '.CodePapr/agent-media/' + 'a'.repeat(32) + '.mp3';
      const tool = { id: 'tts', name: 'media', status: 'success', arguments: { action: 'synthesize_speech' },
        output: JSON.stringify({ kind: 'speech', path }) };
      const messages = [
        { id: 'm1', role: 'user', timestamp: 1000, content: 'Voice sample' },
        { id: 'm2', role: 'assistant', timestamp: 2000, content: 'Sample ready', toolInvocations: [tool] },
      ];
      const responses = {
        ensure_default_project: { path: '/fixture/audio' },
        load_app_settings: { settingsJson: JSON.stringify({ lang: 'en', apiMode: 'local', model: 'fixture' }) },
        load_sessions: { sessionsJson: JSON.stringify([{ id: 's', name: 'Speech', createdAt: 1, updatedAt: 2 }]) },
        load_all_project_meta: { metaJson: JSON.stringify({ active_session_id: 's' }) },
        load_session_messages: { messagesJson: JSON.stringify(messages), revision: 'a'.repeat(64) },
        load_archived_sessions: { sessionsJson: '[]' }, load_checkpoint_records: [],
        save_message_batch: { revision: 'b'.repeat(64) }, aggregate_session_runtime: { runtimeJson: '{}' },
        snapshot_ensure: { ready: true }, snapshot_list: [], list_background_processes: [], scan_workspace_apps: [],
        list_workspace_files: { entries: [], root: '', truncated: false },
      };
      for (const [key, value] of Object.entries(responses)) mock.setHandler(key, () => value);
      let reads = 0;
      mock.setHandler('read_agent_audio', args => {
        if (args.workspacePath !== '/fixture/audio' || args.relativePath !== path) throw Error('Wrong audio asset');
        document.body.dataset.audioReads = String(++reads);
        return { mediaType: 'audio/mpeg', data: '${silence}' };
      });
    })();`);
  await page.goto('/');
  const load = page.getByRole('button', { name: 'Load audio' });
  const audio = page.locator('audio[aria-label="AI-generated speech"]');
  await load.focus();
  await page.keyboard.press('Enter');
  await expect(audio).toBeFocused();
  // Media errors do not bubble to window like script exceptions.
  await audio.dispatchEvent('error', { bubbles: false, cancelable: false });
  await expect(page.getByText('Audio could not be loaded')).toBeVisible();
  await expect(load).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-audio-reads', '2');
  await expect(audio).toBeVisible();
  await expect(audio).toBeFocused();
  await expect(page.getByText('Audio could not be loaded')).toHaveCount(0);
  expect((await page.pageErrors()).map(error => error.message)).toEqual([]);
});
