import { test, expect } from './fixtures';
import { tauriMockInitScript } from './tauriMock';

const roleId = 'activity-role-fixture';
const query = 'public archive first source';
const task = 'Find a primary source in the public archive';
const conversation = 'I found the original issue in the archive. Want to see what surprised me?';
const finding = 'The original issue records the opening date.';
const firstSummary = 'Catalogued the first public-topic idea.';
const secondSummary = 'Decided to develop the next idea after resting.';

test('a character resumes autonomous work after reload with its own journal', async ({ page }) => {
  test.setTimeout(60_000);
  await page.addInitScript(`${tauriMockInitScript}
    (() => {
      const mock = window.__CODEPAPR_E2E__;
      const roleId = ${JSON.stringify(roleId)};
      const mockEndpoint = 'https://role-activity.test/v1';
      const snapshotKey = 'e2e-role-activity-snapshot';
      const requestsKey = 'e2e-role-activity-requests';
      const chatKey = 'e2e-role-activity-chat';
      const profile = {
        id: 'activity-model', name: 'Activity fixture', apiMode: 'custom', apiFormat: 'openai',
        baseURL: mockEndpoint, apiKey: 'not-a-real-key', model: 'activity-fixture', maxTokens: 16_384,
      };
      const character = { id: roleId, name: 'Independent Atlas', personality: 'Prefers primary sources and concise notes.' };
      mock.setHandler('load_app_settings', () => ({ settingsJson: JSON.stringify({
        lang: 'en', experimentalCharacters: true, modelProfiles: [profile],
        primaryProfileId: profile.id, fastModelEnabled: false,
      }) }));
      mock.setHandler('load_app_characters', () => ({
        charactersJson: JSON.stringify({ characters: [character] }),
        revision: 1, dbPath: '',
      }));
      mock.setHandler('list_background_processes', () => []);
      mock.setHandler('list_workspace_files', () => ({ root: '', entries: [], truncated: false }));
      const read = () => JSON.parse(localStorage.getItem(snapshotKey) ?? '{"activityJson":null,"revision":0}');
      const requests = () => JSON.parse(localStorage.getItem(requestsKey) ?? '[]');
      mock.setHandler('load_character_activity', read);
      mock.setHandler('save_character_activity', ({ expectedRevision, activityJson }) => {
        const revision = read().revision;
        if (revision !== expectedRevision) throw new Error('character-activity-conflict');
        const nextRevision = Math.max(Date.now(), revision + 1);
        localStorage.setItem(snapshotKey, JSON.stringify({ activityJson, revision: nextRevision }));
        return { revision: nextRevision };
      });
      mock.setHandler('test_role_activity_snapshot', () => JSON.parse(read().activityJson ?? '{}'));
      mock.setHandler('test_role_activity_requests', requests);
      mock.setHandler('test_role_activity_chat', () => JSON.parse(localStorage.getItem(chatKey) ?? '[]'));
      mock.setHandler('save_message_batch', ({ sessionId, messagesJson }) => {
        if (sessionId === 'activity-chat') localStorage.setItem(chatKey, messagesJson);
        return { revision: 'f'.repeat(64) };
      });
      let finishSearch;
      mock.setHandler('search_web', ({ query }) => new Promise((resolve) => {
        if (query !== ${JSON.stringify(query)}) throw new Error('Unexpected search');
        finishSearch = () => resolve({ results: [{ url: 'https://example.com/archive', title: 'Public archive', snippet: 'The first source.' }] });
      }));
      mock.setHandler('test_role_activity_finish_search', () => finishSearch());
      mock.setHandler('test_role_activity_make_due', () => {
        const { activityJson, revision } = read();
        const state = JSON.parse(activityJson);
        state.activities[roleId].nextRunAt = Date.now() - 1000;
        localStorage.setItem(snapshotKey, JSON.stringify({ activityJson: JSON.stringify(state), revision: revision + 1 }));
      });

      const responses = new Map();
      mock.setHandler('plugin:http|fetch', ({ clientConfig }) => {
        if (clientConfig.url !== mockEndpoint + '/chat/completions') throw new Error('Unexpected model endpoint');
        const request = JSON.parse(new TextDecoder().decode(new Uint8Array(clientConfig.data)));
        const recorded = requests();
        const identity = recorded.length + 1;
        recorded.push({ request, claim: JSON.parse(read().activityJson).claim });
        localStorage.setItem(requestsKey, JSON.stringify(recorded));
        const summary = identity === 2 ? ${JSON.stringify(firstSummary)} : ${JSON.stringify(secondSummary)};
        const note = { status: identity === 2 ? 'completed' : 'resting', task: ${JSON.stringify(task)}, summary,
          followUp: 'Compare primary sources.', nextIntervalMinutes: 90, sources: ['https://example.com/archive'],
          chatMessage: identity === 2 ? ${JSON.stringify(conversation)} : 'This idle message should not be shared.',
          memoryUpdate: { topic: 'Public archive', finding: ${JSON.stringify(finding)} } };
        const choice = identity === 1 ? { index: 0, message: { role: 'assistant', content: null, tool_calls: [{
          id: 'public-search', type: 'function', function: { name: 'websearch', arguments: JSON.stringify({ query: ${JSON.stringify(query)} }) },
        }] }, finish_reason: 'tool_calls' }
          : { index: 0, message: { role: 'assistant', content: JSON.stringify(note) }, finish_reason: 'stop' };
        const response = {
          id: 'role-run-' + identity, object: 'chat.completion', model: 'activity-fixture',
          choices: [choice],
          usage: identity === 1 ? { prompt_tokens: 431, completion_tokens: 38, total_tokens: 469 }
            : identity === 2 ? { prompt_tokens: 350, completion_tokens: 7500, total_tokens: 7850 }
              : { prompt_tokens: 350, completion_tokens: 32, total_tokens: 382 },
        };
        responses.set(identity, [...new TextEncoder().encode(JSON.stringify(response)), 0]);
        return identity;
      });
      mock.setHandler('plugin:http|fetch_send', ({ rid }) => ({
        status: 200, statusText: 'OK', url: mockEndpoint + '/chat/completions',
        headers: [['content-type', 'application/json']], rid,
      }));
      mock.setHandler('plugin:http|fetch_read_body', ({ rid }) => {
        const bytes = responses.get(rid) ?? [1];
        responses.delete(rid);
        return bytes;
      });
    })();
  `);

  await page.goto('/');
  const mountBoundConversation = () => page.evaluate(async (characterId) => {
    const agentModule = '/src/store/agentStore.ts';
    const { useAgentStore } = await import(agentModule);
    const messages = await window.__TAURI_INTERNALS__.invoke('test_role_activity_chat');
    useAgentStore.setState({ workspacePath: '/fixture/activity', activeSessionId: 'activity-chat',
      sessions: [{ id: 'activity-chat', name: 'Atlas chat', provider: 'openai', model: 'activity-fixture',
        createdAt: 1, updatedAt: 1, activeCharacterId: characterId }],
      sessionMessages: { 'activity-chat': messages }, sessionMessagesLoading: false,
      _messageLoadFailedSessions: {}, messages,
    });
  }, roleId);
  await mountBoundConversation();
  const openActivity = async () => {
    await page.getByRole('button', { name: 'Characters', exact: true }).click();
    await page.getByRole('button', { name: 'Background activity', exact: true }).click();
  };
  const readSnapshot = () => page.evaluate(() => window.__TAURI_INTERNALS__.invoke<{
    activities?: Record<string, { enabled: boolean; summary: string; nextRunAt: number; lastRunAt: number;
      memories?: { topic: string; findings: { text: string }[] }[]; budget: { usedTokens: number; limitTokens: number } }>;
  }>('test_role_activity_snapshot'));
  const readChat = () => page.evaluate(() => window.__TAURI_INTERNALS__.invoke<{ role: string; content: string }[]>('test_role_activity_chat'));
  const readRequests = () => page.evaluate(() => window.__TAURI_INTERNALS__.invoke<{
    request: { messages: unknown[]; tools?: unknown[]; max_tokens: number };
    claim: { characterId: string; reservedTokens: number } | null;
  }[]>('test_role_activity_requests'));

  await openActivity();
  expect(await readRequests()).toHaveLength(0);
  const tokenLimit = () => page.getByRole('spinbutton', { name: 'Daily token limit' });
  const interval = () => page.getByRole('spinbutton', { name: 'Check interval (minutes)' });
  await expect(tokenLimit()).toHaveValue('10000000');
  await interval().fill('1');
  await page.getByRole('checkbox', { name: 'Allow search and reading of public web pages' }).check();
  await page.getByRole('button', { name: 'Enable background activity' }).click();
  expect(await readRequests()).toHaveLength(0);
  const clockLockHeld = () => page.evaluate(async () => {
    const locks = await navigator.locks.query();
    return locks.held?.some((lock) => lock.name === 'codepapr-character-activity') ?? false;
  });
  await expect.poll(clockLockHeld).toBe(true);
  await page.getByRole('button', { name: 'Run once' }).click();
  await expect(page.getByText(`This run · Searching · ${query}`, { exact: true })).toBeVisible();
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('test_role_activity_finish_search'));
  await expect.poll(async () => (await readSnapshot()).activities?.[roleId]?.summary).toBe(firstSummary);
  await expect.poll(async () => (await readSnapshot()).activities?.[roleId]?.budget.usedTokens).toBe(8_319);
  const completed = (await readSnapshot()).activities![roleId]!;
  expect(completed.nextRunAt - completed.lastRunAt).toBe(60_000);
  expect(completed.memories?.[0]).toMatchObject({ topic: 'Public archive', findings: [{ text: finding }] });
  await expect.poll(readChat).toEqual([{ id: expect.stringMatching(/^character-activity:/), role: 'assistant',
    content: `**Independent Atlas**\n\n${conversation}`, timestamp: expect.any(Number) }]);
  await expect(page.getByText(firstSummary, { exact: true }).first()).toBeVisible();
  await expect(page.locator('summary').filter({ hasText: task })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Public archive' })).toBeVisible();
  await tokenLimit().fill('65000000');
  await expect(page.getByText('Unsaved changes', { exact: true })).toBeVisible();
  const discard = page.waitForEvent('dialog').then(async (dialog) => {
    expect(dialog.message()).toContain('unsaved changes');
    await dialog.dismiss();
  });
  await page.getByRole('button', { name: 'Basic', exact: true }).click();
  await discard;
  await expect(tokenLimit()).toHaveValue('65000000');
  await page.getByRole('button', { name: 'Save activity settings' }).click();
  await expect.poll(async () => {
    const budget = (await readSnapshot()).activities?.[roleId]?.budget;
    return { limit: budget?.limitTokens, used: budget?.usedTokens };
  }).toEqual({ limit: 65_000_000, used: 8_319 });

  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('test_role_activity_make_due'));
  await page.reload();
  await mountBoundConversation();
  await expect.poll(async () => (await readSnapshot()).activities?.[roleId]?.summary, { timeout: 30_000 }).toBe(secondSummary);
  const recorded = await readRequests();
  expect(recorded).toHaveLength(3);
  expect(recorded.every(({ claim }) => claim?.characterId === roleId)).toBe(true);
  expect(JSON.stringify(recorded[0]?.request.messages)).toContain('Prefers primary sources');
  expect(JSON.stringify(recorded[1]?.request.messages)).toContain('Public archive');
  expect(JSON.stringify(recorded[2]?.request.messages)).toContain(firstSummary);
  expect(recorded[0]?.request.tools).toHaveLength(2);
  expect(recorded.every(({ request }) => request.max_tokens === 16_384)).toBe(true);
  expect(recorded.every(({ request, claim }) => (claim?.reservedTokens ?? 0) > request.max_tokens)).toBe(true);

  await openActivity();
  await expect(tokenLimit()).toHaveValue('65000000');
  await expect(interval()).toHaveValue('1');
  await expect(page.getByText('Activity settings saved.', { exact: true })).toBeVisible();
  await expect(page.getByText(secondSummary, { exact: true }).first()).toBeVisible();
  await page.locator('summary').filter({ hasText: /^Public archive$/ }).click();
  await expect(page.getByText(finding, { exact: true })).toBeVisible();
  expect(await readChat()).toHaveLength(1);
  await page.getByRole('button', { name: 'Pause background activity' }).click();
  await expect.poll(async () => (await readSnapshot()).activities?.[roleId]?.enabled).toBe(false);
  await expect.poll(clockLockHeld).toBe(false);
  expect(await readRequests()).toHaveLength(3);
});
