import type { Page } from './fixtures';
import { tauriMockInitScript } from './tauriMock';

// First installation, then reload the saved settings. Only local fixture data
// crosses the IPC boundary. The real Worker serializes the model request.
export async function bootFirstProfile(page: Page, initial: Record<string, unknown> = {}) {
  await page.route('https://**/*', route => route.abort());
  await page.addInitScript(tauriMockInitScript + `
    (() => {
      localStorage.setItem('codepapr-agent-runtime', 'worker');
      const mock = window.__CODEPAPR_E2E__;
      const settings = () => sessionStorage.getItem('saved-settings') || ${JSON.stringify(JSON.stringify({ lang: 'en', ...initial }))};
      mock.setHandler('load_app_settings', () => ({ settingsJson: settings() }));
      mock.setHandler('save_app_settings', ({ settingsJson }) => {
        sessionStorage.setItem('saved-settings', settingsJson);
        return { settingsJson };
      });
      mock.setHandler('ensure_default_project', () => ({ path: '/fixture/model' }));
      mock.setHandler('load_sessions', () => ({ sessionsJson: '[]' }));
      mock.setHandler('load_all_project_meta', () => ({ metaJson: '{}' }));
      mock.setHandler('load_project_state', () => ({ stateJson: null }));
      mock.setHandler('list_background_processes', () => []);
      mock.setHandler('list_workspace_files', () => ({ root: '', entries: [], truncated: false }));
      mock.setHandler('read_memory_file', ({ withRevision }) =>
        withRevision ? { content: null, revision: '0'.repeat(64) } : null);
      mock.setHandler('save_message_batch', () => ({ revision: 'e'.repeat(64) }));

      const requests = [], ended = new Set();
      mock.setHandler('fixture-requests', () => requests);
      mock.setHandler('plugin:http|fetch', ({ clientConfig }) => {
        const { url, headers, data } = clientConfig;
        const body = JSON.parse(new TextDecoder().decode(new Uint8Array(data)));
        const tag = body.model === 'gpt-6.3-astra' ? 'openai' : body.model;
        const auth = new Headers(headers).get('authorization') === 'Bearer fixture-' + tag;
        const team = new Headers(headers).get('X-Team');
        requests.push({ url, auth, body, team });
        return requests.length;
      });
      mock.setHandler('plugin:http|fetch_send', ({ rid }) => ({
        rid, url: requests[rid - 1].url, status: 200, statusText: 'OK',
        headers: [['content-type', requests[rid - 1].body.stream ? 'text/event-stream' : 'application/json']],
      }));
      mock.setHandler('plugin:http|fetch_read_body', ({ rid }) => {
        if (ended.has(rid)) return [1];
        ended.add(rid);
        if (!requests[rid - 1].body.stream) {
          const reply = { choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] };
          return [...new TextEncoder().encode(JSON.stringify(reply)), 0];
        }
        const events = [
          { type: 'response.output_text.delta', delta: 'Fixture route confirmed.' },
          { type: 'response.completed', response: { id: 'response-1', status: 'completed', usage: {
            input_tokens: 12, output_tokens: 4, total_tokens: 16,
          } } },
        ];
        const sse = events.map(item => 'data: ' + JSON.stringify(item) + '\\n\\n').join('');
        return [...new TextEncoder().encode(sse), 0];
      });
    })();`);
  await page.goto('/');
}
