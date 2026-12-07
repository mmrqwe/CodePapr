import { test, expect } from './fixtures';
import { tauriMockInitScript } from './tauriMock';

test('desktop chat opens web links through the system browser', async ({ page, context }) => {
  const bookUrl = 'https://www.pbr-book.org/4ed/contents';
  const releaseUrl = 'https://github.com/dashuai009/pbrt-v4-zh/releases/latest?view=all&lang=zh#assets';
  await page.addInitScript(`${tauriMockInitScript}
    window.isTauri = true;
    window.__CODEPAPR_E2E__.setHandler('load_app_settings', () => ({
      settingsJson: JSON.stringify({ lang: 'en', apiMode: 'local', model: 'fixture-chat-links' }),
    }));
  `);
  await page.goto('/');
  await page.evaluate(async ({ bookUrl, releaseUrl }) => {
    const agentModule = '/src/store/agentStore.ts';
    const { useAgentStore } = await import(agentModule);
    // @ts-expect-error injected by tauriMock
    const mock = window.__CODEPAPR_E2E__;
    const requests: unknown[] = [];
    mock.setHandler('open_browser_target', (args: { url: string }) => {
      requests.push(args);
      if (args.url === releaseUrl) throw new Error('Browser could not open the link');
    });
    mock.setHandler('test_chat_link_requests', () => requests);

    useAgentStore.setState({
      messages: [{
        id: 'chat-links',
        role: 'assistant',
        content: `[PBRT online](${bookUrl}) · [Chinese PDF](${releaseUrl})`,
        timestamp: Date.now(),
      }],
    });
  }, { bookUrl, releaseUrl });

  await page.getByRole('link', { name: 'PBRT online' }).click();
  await page.getByRole('link', { name: 'Chinese PDF' }).click({ button: 'middle' });
  await expect(page.getByRole('alert')).toContainText('Browser could not open the link');
  expect(await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('test_chat_link_requests')))
    .toEqual([{ url: bookUrl }, { url: releaseUrl }]);
  expect(context.pages()).toEqual([page]);
});
