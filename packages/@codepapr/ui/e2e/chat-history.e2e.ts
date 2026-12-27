import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { openStreamingChat } from './streamingChat';
import { tauriMockInitScript } from './tauriMock';

async function boot(page: Page) {
  await page.setViewportSize({ width: 1180, height: 760 });
  await page.addInitScript(`${tauriMockInitScript}
    (() => {
      const mock = window.__CODEPAPR_E2E__;
      const history = [];
      for (let i = 1; i <= 320; i++) {
        const add = (role, key, content) => history.push({
          id: key + '-' + i, role, content, workMode: 'agent', timestamp: 300 * history.length,
        });
        add('user', 'user', 'File review ' + i + '\\n' + '- Preserve editor state\\n'.repeat(8));
        add('assistant', 'progress', 'Checking file-' + i + '.ts');
        add('assistant', 'result', 'Done **' + i + '**\\n\\nUpdated the editor and verified the selection.');
      }
      const responses = {
        ensure_default_project: { path: '/fixture/history' },
        load_app_settings: { settingsJson: JSON.stringify({
          lang: 'en', apiMode: 'local', model: 'history-fixture', chatRenderBatchRounds: 6,
          themeMode: 'light', followSystem: false,
        }) },
        load_sessions: { sessionsJson: JSON.stringify([{ id: 'history', name: 'Project notes', createdAt: 1, updatedAt: 2 }]) },
        load_all_project_meta: { metaJson: JSON.stringify({ active_session_id: 'history' }) },
        load_session_messages: { messagesJson: JSON.stringify(history), revision: 'a'.repeat(64) },
        load_archived_sessions: { sessionsJson: '[]' },
        aggregate_session_runtime: { runtimeJson: '{}' }, snapshot_ensure: { ready: true },
        list_workspace_files: { entries: [], root: '', truncated: false },
        list_background_processes: [], scan_workspace_apps: [], load_checkpoint_records: [],
      };
      for (const [key, value] of Object.entries(responses)) mock.setHandler(key, () => value);
    })();`);
  await page.goto('/');
  await expect(page.locator('[data-window-item][data-message-id="result-320"]')).toBeInViewport();
}

test('the mode selector obeys the session lock and keyboard changes never submit the draft', async ({ page }) => {
  await boot(page);
  const mode = page.getByRole('combobox', { name: 'Current Mode' });
  const input = page.locator('.chat-input-box textarea');
  await expect(mode).toHaveValue('agent');
  await expect(mode.getByRole('option')).toHaveText(['Ask', 'Plan', 'Agent']);
  await input.fill('Keep as a draft');
  await mode.press('ArrowUp');
  await expect(mode).toHaveValue('plan');
  await mode.press('Home');
  await expect(mode).toHaveValue('ask');
  await expect(input).toHaveValue('Keep as a draft');
  await expect(mode).toBeFocused();
  await mode.press('End');
  await expect(mode).toHaveValue('agent');
  await expect(page.locator('[data-window-item][data-message-id="user-320"]')).toHaveCount(1);
});

test('long histories stay bounded and the keyboard can reach the first and latest turns', async ({ page }) => {
  await boot(page);
  const bar = page.getByRole('button', { name: 'Turns · 320' });
  const chat = page.locator('[data-chat-scroll]');
  await expect(chat.locator('[data-window-item]')).toHaveCount(12);
  await expect(bar.locator('.rounds-indicator-tick')).toHaveCount(33);
  await bar.focus();
  await page.keyboard.press('Enter');
  const list = page.getByRole('listbox', { name: 'Turns · 320' });
  await expect(list).toBeFocused();
  const rows = await list.getByRole('option').count();
  expect(rows).toBeGreaterThanOrEqual(12);
  expect(rows).toBeLessThanOrEqual(20);
  await expect(list.locator('[aria-current=true]')).toBeInViewport();
  await page.keyboard.press('Home');
  await expect(list.getByRole('option', { selected: true })).toContainText('File review 1');
  await page.keyboard.press('Enter');
  await expect(bar).toBeFocused();
  await expect(chat.locator('[data-window-item][data-message-id="user-1"]')).toBeInViewport();
  await page.getByRole('button', { name: 'Jump to latest' }).click();
  await expect(chat.locator('[data-window-item][data-message-id="result-320"]')).toBeInViewport();
  await expect(chat.locator('[data-window-item]')).toHaveCount(12);
  await expect(page.locator('[data-chat-latest]')).toHaveCount(0);
});

test('search finds folded steps and changing the loaded window preserves the reading position', async ({ page }) => {
  await boot(page);
  const chat = page.locator('[data-chat-scroll]');
  const search = page.getByRole('searchbox').first();
  await search.fill('Checking file-104.ts');
  await expect(page.locator('.search-panel-item')).toHaveCount(1);
  await search.press('Enter');
  await expect(chat.locator('[data-window-item][data-message-id="result-104"]')).toBeInViewport();
  await expect(chat.locator('[data-window-item][data-message-id="progress-104"]')).toHaveCount(0);
  const target = chat.locator('[data-window-item][data-message-id="user-106"]');
  await target.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await expect(target).toBeInViewport();
  // Allow a user scroll event and its animation frame to run before a delayed
  // size change (the equivalent of an image loading above the viewport).
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  const top = () => target.evaluate((el) => Math.round(el.getBoundingClientRect().top));
  const before = await top();
  await chat.locator('[data-window-item]').first().evaluate((el) => { el.style.paddingTop = '200px'; });
  await expect.poll(() => top()).toBe(before);
  await chat.evaluate((el) => { el.scrollTop = 0; });
  await expect(chat.locator('[data-window-item][data-message-id="user-1"]')).toBeInViewport();
  await chat.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(chat.locator('[data-window-item][data-message-id="result-320"]')).toBeInViewport();
});

test('a failed write survives cache pressure and can be copied and retried before leaving', async ({ page }) => {
  const { input, finish, prompts } = await openStreamingChat(page);
  await finish();
  await expect(page.getByText('Complete turn 1.', { exact: true })).toBeVisible();
  await page.evaluate(() => {
    const mock = window.__CODEPAPR_E2E__;
    let allow = false;
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText: async (text: string) => { copied = text; } },
    });
    mock.setHandler('fixture-copy', () => copied);
    mock.setHandler('fixture-retry', () => { allow = true; });
    mock.setHandler('save_message_batch', ({ messagesJson }: { messagesJson: string }) => {
      if (!allow && messagesJson.includes('Locally edited')) throw new Error('session-history-conflict');
      return { revision: 'a'.repeat(64) };
    });
    mock.setHandler('load_session_messages', () => ({ messagesJson: '[]', revision: 'b'.repeat(64) }));
  });
  await input.fill('Locally edited');
  await input.press('Enter');
  await expect(page.getByText('Complete turn 2.', { exact: true })).toBeVisible();
  const notice = page.locator('[data-chat-notices]').getByRole('alert').filter({ hasText: 'Conversation not saved' });
  await expect(notice).toContainText('Another window');
  for (let i = 0; i < 5; i++) await page.getByTitle('Create a new task session.', { exact: true }).click();
  await expect(notice.getByRole('button', { name: 'Copy conversation text' })).toHaveCount(0);
  await notice.getByRole('button', { name: 'Start first turn' }).click();
  await expect(page.getByText('Locally edited', { exact: true })).toBeVisible();
  await notice.getByRole('button', { name: 'Copy conversation text' }).press('Enter');
  const copied = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke<string>('fixture-copy'));
  expect(copied).toContain('Locally edited');
  expect(copied).toContain('Complete turn 2.');
  expect(copied).not.toContain('/fixture/chat');

  await page.getByRole('button', { name: 'Switch or manage recent workspace projects.' }).click();
  await page.getByRole('button', { name: 'Close Current Project' }).click();
  const warning = page.getByRole('dialog', { name: 'Close Current Project' });
  await expect(warning).toContainText('unsaved messages or other changes');
  await warning.getByRole('button', { name: 'Cancel' }).click();
  await expect(warning).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('fixture-retry'));
  await notice.getByRole('button', { name: 'Retry saving' }).click();
  await expect(notice).toHaveCount(0);
  await expect(page.getByText('Complete turn 2.', { exact: true })).toBeVisible();
  expect(await prompts()).toHaveLength(2);
});
