import { test, expect } from './fixtures';
import { tauriMockInitScript } from './tauriMock';

test('a text-only model can receive a window grant that is revoked when switching chats', async ({ page }) => {
  await page.addInitScript(`${tauriMockInitScript}
    (() => {
      const mock = window.__CODEPAPR_E2E__;
      const profile = {
        id: 'text', name: 'Text', apiMode: 'custom', apiFormat: 'response',
        baseURL: 'https://api.openai.com/v1', apiKey: 'placeholder-e2e', model: 'text-only-fixture',
        maxTokens: 4096, multimodalEnabled: false,
      };
      mock.setHandler('load_app_settings', () => ({
        settingsJson: JSON.stringify({ lang: 'en', modelProfiles: [profile], primaryProfileId: profile.id }),
      }));
      mock.setHandler('ensure_default_project', () => ({ path: '/fixture/desktop-use' }));
      mock.setHandler('load_sessions', () => ({ sessionsJson: '[]' }));
      mock.setHandler('load_all_project_meta', () => ({ metaJson: '{"active_session_id":"null"}' }));
      mock.setHandler('load_project_state', () => ({ stateJson: null }));
      mock.setHandler('list_background_processes', () => []);
      mock.setHandler('list_workspace_files', () => ({ root: '', entries: [], truncated: false }));
      mock.setHandler('save_message_batch', () => ({ revision: 'f'.repeat(64) }));
      mock.setHandler('desktop_list', () => [
        { id: 'first', title: 'Calculator', app: 'Calculator' },
        { id: 'second', title: 'Draft notes', app: 'Notepad' },
      ]);
      mock.setHandler('desktop_begin_grant', ({ windowId }) => {
        if (windowId !== 'second') throw new Error('The selected window was not passed');
        return 'lease-1';
      });
      mock.setHandler('desktop_grant', ({ requestId }) => {
        if (requestId !== 'lease-1') throw new Error('The approval request was not passed');
        return { leaseId: 'lease-1', title: 'Draft notes', app: 'Notepad', durationMs: 60_000 };
      });
      mock.setHandler('desktop_revoke', ({ leaseId }) => {
        if (leaseId !== 'lease-1') throw new Error('Unexpected lease ID');
        mock.setHandler('revoked', () => true);
      });
    })();
  `);
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'OpenAI Media' })).toBeVisible();

  const newSession = page.getByRole('button', { name: /New Session/ });
  await newSession.click();
  const controls = page.getByRole('button', { name: 'Computer use', exact: true });
  await expect(controls).toHaveAttribute('title', 'Computer use with named controls');
  await controls.click();
  const dialog = page.getByRole('dialog', { name: 'Choose a window' });
  await dialog.getByRole('combobox').selectOption('second');
  await dialog.getByRole('button', { name: 'Allow' }).click();
  await expect(page.getByRole('button', { name: 'Stop computer use' })).toHaveAttribute('title', /Draft notes/);

  await newSession.click();
  await expect(page.getByRole('button', { name: 'Computer use', exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__TAURI_INTERNALS__.invoke('revoked'))).toBe(true);
});
