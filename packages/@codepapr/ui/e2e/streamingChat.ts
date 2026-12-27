import type { QuestionData } from '@codepapr/types';
import { expect, type Page } from './fixtures';
import { tauriMockInitScript } from './tauriMock';

// Keep the real Worker, store and streaming parser. Only the transport and
// project persistence are mocked, with a deliberately late first response.
export async function bootStreamingChat(page: Page, firstQuestion?: QuestionData | string) {
  await page.setViewportSize({ width: 960, height: 620 });
  await page.addInitScript(`${tauriMockInitScript}
    (() => {
      const mock = window.__CODEPAPR_E2E__;
      localStorage.setItem('codepapr-agent-runtime', 'worker');
      const modelURL = location.origin + '/fixture-chat';
      const profile = {
        id: 'model', name: 'Fixture', apiMode: 'custom', apiFormat: 'openai', baseURL: modelURL,
        apiKey: 'e2e-fixture', model: 'fixture', maxTokens: 4096, multimodalEnabled: false,
      };
      const firstQuestion = ${JSON.stringify(firstQuestion ?? null)};
      const prompts = [];
      let firstMessages;
      const ended = new Set();
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      mock.setHandler('plugin:http|fetch', ({ clientConfig }) => {
        if (clientConfig.url !== modelURL + '/chat/completions') throw Error('Unexpected model URL');
        const { messages } = JSON.parse(new TextDecoder().decode(new Uint8Array(clientConfig.data)));
        firstMessages ??= messages;
        prompts.push(messages.filter(item => item.role === 'user').at(-1)?.content);
        return prompts.length;
      });
      mock.setHandler('plugin:http|fetch_send', ({ rid }) => ({
        status: 200, statusText: 'OK', url: modelURL + '/chat/completions',
        headers: [['content-type', 'text/event-stream']], rid,
      }));
      mock.setHandler('plugin:http|fetch_read_body', async ({ rid }) => {
        if (ended.has(rid)) return [1];
        ended.add(rid);
        if (rid === 1) await gate;
        const ask = rid === 1 && firstQuestion;
        const tool = ask && typeof ask !== 'string';
        const delta = tool ? { tool_calls: [{
          index: 0, id: 'ask-1', type: 'function',
          function: { name: 'question', arguments: JSON.stringify(ask) },
        }] } : { content: ask || 'Complete turn ' + rid + '.' };
        const chunk = { id: 'fixture-' + rid, choices: [
          { index: 0, delta, finish_reason: tool ? 'tool_calls' : 'stop' },
        ] };
        const data = 'data: ' + JSON.stringify(chunk) + '\\n\\ndata: [DONE]\\n\\n';
        return [...new TextEncoder().encode(data), 0];
      });
      mock.setHandler('fixture-release', () => release());
      mock.setHandler('fixture-prompts', () => prompts.slice());
      mock.setHandler('fixture-first-messages', () => firstMessages);
      mock.setHandler('load_app_settings', () => ({ settingsJson: JSON.stringify({
        lang: 'en', modelProfiles: [profile], primaryProfileId: profile.id, fastModelEnabled: false,
      }) }));
      mock.setHandler('ensure_default_project', () => ({ path: '/fixture/chat' }));
      mock.setHandler('load_sessions', () => ({ sessionsJson: '[]' }));
      mock.setHandler('load_all_project_meta', () => ({ metaJson: '{}' }));
      mock.setHandler('load_project_state', () => ({ stateJson: null }));
      mock.setHandler('list_background_processes', () => []);
      mock.setHandler('list_workspace_files', () => ({ root: '', entries: [], truncated: false }));
      mock.setHandler('read_memory_file', ({ withRevision }) =>
        withRevision ? { content: null, revision: '0'.repeat(64) } : null);
      mock.setHandler('save_message_batch', () => ({ revision: 'e'.repeat(64) }));
    })();`);
  await page.goto('/');
}

export async function openStreamingChat(page: Page, firstQuestion?: QuestionData | string) {
  await bootStreamingChat(page, firstQuestion);
  await page.getByRole('button', { name: /New Session/ }).click();
  if (firstQuestion) await page.getByRole('combobox', { name: 'Current Mode' }).selectOption('plan');
  const input = page.locator('.chat-input-box textarea');
  await input.fill('Start first turn');
  await input.press('Enter');
  const prompts = () => page.evaluate(() => window.__TAURI_INTERNALS__.invoke<string[]>('fixture-prompts'));
  const finish = () => page.evaluate(() => window.__TAURI_INTERNALS__.invoke('fixture-release'));
  await expect.poll(prompts).toHaveLength(1);
  return { input, prompts, finish, queue: page.getByTestId('queue-strip') };
}
