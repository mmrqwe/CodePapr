import { test, expect } from './fixtures';
import { tauriMockInitScript } from './tauriMock';

const roleId = 'activity-role-fixture';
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
      const profile = {
        id: 'activity-model', name: 'Activity fixture', apiMode: 'custom', apiFormat: 'openai',
        baseURL: mockEndpoint, apiKey: 'not-a-real-key', model: 'activity-fixture', maxTokens: 2048,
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
        const summary = identity === 1 ? ${JSON.stringify(firstSummary)} : ${JSON.stringify(secondSummary)};
        const note = { status: identity === 1 ? 'completed' : 'resting', summary, followUp: 'Compare primary sources.', nextIntervalMinutes: 90 };
        const response = {
          id: 'role-run-' + identity, object: 'chat.completion', model: 'activity-fixture',
          choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(note) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 350, completion_tokens: 32, total_tokens: 382 },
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
  const openActivity = async () => {
    await page.getByRole('button', { name: 'Characters', exact: true }).click();
    await page.getByRole('button', { name: 'Background activity', exact: true }).click();
  };
  const readSnapshot = () => page.evaluate(() => window.__TAURI_INTERNALS__.invoke<{
    activities?: Record<string, { enabled: boolean; summary: string; budget: { usedTokens: number; limitTokens: number } }>;
  }>('test_role_activity_snapshot'));
  const readRequests = () => page.evaluate(() => window.__TAURI_INTERNALS__.invoke<{
    request: { messages: unknown[]; tools?: unknown[] };
    claim: { characterId: string } | null;
  }[]>('test_role_activity_requests'));

  await openActivity();
  expect(await readRequests()).toHaveLength(0);
  const tokenLimit = () => page.getByRole('spinbutton', { name: 'Daily token limit' });
  await expect(tokenLimit()).toHaveValue('10000000');
  await page.getByRole('button', { name: 'Enable background activity' }).click();
  expect(await readRequests()).toHaveLength(0);
  const clockLockHeld = () => page.evaluate(async () => {
    const locks = await navigator.locks.query();
    return locks.held?.some((lock) => lock.name === 'codepapr-character-activity') ?? false;
  });
  await expect.poll(clockLockHeld).toBe(true);
  await page.getByRole('button', { name: 'Run once' }).click();
  await expect.poll(async () => (await readSnapshot()).activities?.[roleId]?.summary).toBe(firstSummary);
  await expect.poll(async () => (await readSnapshot()).activities?.[roleId]?.budget.usedTokens).toBe(382);
  await expect(page.getByText(firstSummary, { exact: true }).first()).toBeVisible();
  await tokenLimit().fill('65000000');
  await page.getByRole('button', { name: 'Save activity settings' }).click();
  await expect.poll(async () => {
    const budget = (await readSnapshot()).activities?.[roleId]?.budget;
    return { limit: budget?.limitTokens, used: budget?.usedTokens };
  }).toEqual({ limit: 65_000_000, used: 382 });

  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('test_role_activity_make_due'));
  await page.reload();
  await expect.poll(async () => (await readSnapshot()).activities?.[roleId]?.summary, { timeout: 30_000 }).toBe(secondSummary);
  const recorded = await readRequests();
  expect(recorded).toHaveLength(2);
  expect(recorded.every(({ claim }) => claim?.characterId === roleId)).toBe(true);
  expect(JSON.stringify(recorded[0]?.request.messages)).toContain('Prefers primary sources');
  expect(JSON.stringify(recorded[1]?.request.messages)).toContain(firstSummary);
  expect(recorded.every(({ request }) => (request.tools?.length ?? 0) === 0)).toBe(true);

  await openActivity();
  await expect(tokenLimit()).toHaveValue('65000000');
  await expect(page.getByText(secondSummary, { exact: true }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Pause background activity' }).click();
  await expect.poll(async () => (await readSnapshot()).activities?.[roleId]?.enabled).toBe(false);
  await expect.poll(clockLockHeld).toBe(false);
  expect(await readRequests()).toHaveLength(2);
});
