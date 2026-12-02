import { test, expect } from './fixtures';
import { tauriMockInitScript } from './tauriMock';

test('a text-only Agent requests native window consent from chat and releases it when done', async ({ page }) => {
  await page.addInitScript(`${tauriMockInitScript}
    (() => {
      const mock = window.__CODEPAPR_E2E__;
      localStorage.setItem('codepapr-agent-runtime', 'worker');
      const actions = [
        { action: 'request_access', window: 'Notepad' }, { action: 'inspect' }, { action: 'release' },
      ];
      let calls = 0;
      let stream;
      const modelURL = location.origin + '/fixture-model';
      mock.setHandler('plugin:http|fetch', ({ clientConfig }) => {
        if (clientConfig.url !== modelURL + '/chat/completions') throw new Error('Unexpected model endpoint');
        const index = calls++;
        const action = actions[index];
        const delta = action ? { tool_calls: [{ index: 0, id: 'tool-' + index, type: 'function', function: {
          name: 'computer_use', arguments: JSON.stringify(action),
        } }] } : { content: 'Window check complete.' };
        const chunk = { id: 'fixture-' + index, choices: [{ index: 0, delta, finish_reason: action ? 'tool_calls' : 'stop' }] };
        stream = 'data: ' + JSON.stringify(chunk) + '\\n\\ndata: [DONE]\\n\\n';
        return 1;
      });
      mock.setHandler('plugin:http|fetch_send', () => ({ status: 200, statusText: 'OK',
        url: modelURL + '/chat/completions', headers: [['content-type', 'text/event-stream']], rid: 2 }));
      mock.setHandler('plugin:http|fetch_read_body', () => {
        if (!stream) return [1];
        const bytes = [...new TextEncoder().encode(stream), 0];
        stream = undefined;
        return bytes;
      });
      mock.setHandler('model-calls', () => calls);
      const profile = {
        id: 'text', name: 'Text', apiMode: 'custom', apiFormat: 'openai',
        baseURL: modelURL, apiKey: 'placeholder-e2e', model: 'text-only-fixture',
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
        mock.setHandler('approved', () => true);
        return { leaseId: 'lease-1', title: 'Draft notes', app: 'Notepad', durationMs: 60_000 };
      });
      mock.setHandler('desktop_inspect', ({ leaseId }) => {
        if (leaseId !== 'lease-1') throw new Error('Unexpected lease ID');
        mock.setHandler('inspected', () => true);
        return { observationId: 'controls', title: 'Draft notes', app: 'Notepad', controls: [] };
      });
      mock.setHandler('desktop_revoke', ({ leaseId }) => {
        if (leaseId !== 'lease-1') throw new Error('Unexpected lease ID');
        mock.setHandler('revoked', () => true);
      });
    })();
  `);
  await page.goto('/');
  await page.getByRole('button', { name: /New Session/ }).click();
  await expect(page.getByRole('button', { name: 'Computer use', exact: true })).toHaveCount(0);
  const composer = page.locator('textarea').last();
  await composer.fill('Inspect my open Notepad window.');
  await composer.press('Enter');
  await expect.poll(() => page.evaluate(() => window.__TAURI_INTERNALS__.invoke('approved'))).toBe(true);
  await expect.poll(() => page.evaluate(() => window.__TAURI_INTERNALS__.invoke('inspected'))).toBe(true);
  await expect.poll(() => page.evaluate(() => window.__TAURI_INTERNALS__.invoke('revoked'))).toBe(true);
  await expect(page.getByText('Window check complete.', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('model-calls'))).toBe(4);
});
