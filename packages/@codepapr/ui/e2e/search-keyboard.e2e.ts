import { expect, test, type Page } from './fixtures';
import { openStreamingChat } from './streamingChat';
import { tauriMockInitScript } from './tauriMock';

test.use({ viewport: { width: 1000, height: 680 }, deviceScaleFactor: 1.5 });

async function boot(page: Page, lang = 'en', sessionCount = 2) {
  await page.addInitScript(`${tauriMockInitScript}
    (() => {
      const mock = window.__CODEPAPR_E2E__;
      const settings = {
        lang: '${lang}', apiMode: 'local', model: 'search-fixture', experimentalCharacters: true,
        recentWorkspaces: [{ name: 'Sample', path: '/fixture/search', lastOpenedAt: 1 }],
      };
      const count = ${sessionCount};
      const ids = count === 2 ? ['North', 'South']
        : Array.from({ length: count }, (_, i) => i === Math.floor(count / 2) ? 'North' : 'Task ' + i);
      const sessions = ids.map((id, i) => ({ id, name: id, createdAt: 1, updatedAt: count - i }));
      const replies = {
        load_app_settings: { settingsJson: JSON.stringify(settings), revision: '1' },
        ensure_default_project: { path: '/fixture/search' },
        load_sessions: { sessionsJson: JSON.stringify(sessions) },
        load_all_project_meta: { metaJson: JSON.stringify({ active_session_id: 'North' }) },
        load_archived_sessions: { sessionsJson: '[]' },
        aggregate_session_runtime: { runtimeJson: '{}' }, snapshot_ensure: { ready: true },
        save_message_batch: { revision: 'b'.repeat(64) },
        delete_session: { restoreRevision: 'c'.repeat(64) },
        list_workspace_files: { entries: [], root: '', truncated: false },
        list_background_processes: [], scan_workspace_apps: [], load_checkpoint_records: [],
      };
      for (const [key, value] of Object.entries(replies)) mock.setHandler(key, () => value);
      mock.setHandler('load_session_messages', ({ sessionId }) => ({
        messagesJson: JSON.stringify(Array.from({ length: 60 }, (_, i) => ({
          id: sessionId + '-' + i, role: 'user', content: sessionId + ' 甲 marker ' + i, timestamp: i + 1,
        }))), revision: 'a'.repeat(64),
      }));
      mock.setHandler('search_workspace_paths', ({ query, filesOnly }) => ({
        query, truncated: !filesOnly, matches: filesOnly ? [{ path: 'marker.md', name: 'marker.md', isDir: false }]
          : Array.from({ length: 100 }, (_, i) => ({ path: 'marker-' + i, name: 'marker-' + i, isDir: true })),
      }));
      mock.setHandler('search_workspace_text', ({ query }) => ({
        query, matches: ['src', 'tests'].map(dir => ({ path: dir + '/marker.md', line: 1, column: 1, preview: 'marker' })),
      }));
      mock.setHandler('read_text_file', ({ relativePath }) => ({ path: relativePath, content: 'marker', bytes: 6 }));
    })();`);
  await page.goto('/');
  await expect(page.locator('[data-message-id="North-59"]').first()).toBeVisible();
  return page.getByRole('searchbox').first();
}

test('a long sidebar follows selection, keeps manual browsing and moves focus past removed sessions', async ({ page }) => {
  await boot(page, 'en', 3000);
  const list = page.getByRole('list', { name: 'Session', exact: true });
  const current = list.locator('button[aria-current="true"]');
  await expect(current).toHaveText('North');
  await expect(current).toBeInViewport({ ratio: 0.98 });
  expect(await list.getByRole('listitem').count()).toBeLessThan(60);
  await list.evaluate(el => { el.scrollTop = 0; });
  const first = list.getByRole('button', { name: 'Task 0', exact: true });
  const last = list.getByRole('button', { name: 'Task 2999', exact: true });
  await expect(first).toBeInViewport();
  await first.press('End');
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport({ ratio: 0.98 });
  await expect(current).toHaveText('North');
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-message-id="Task 2999-59"]').first()).toBeVisible();
  await expect(current).toHaveText('Task 2999');
  await last.press('Home');
  await expect(first).toBeFocused();
  await first.press('Tab');
  await expect(list.locator(':focus')).toHaveText('Archive');
  await page.keyboard.press('Enter');
  await expect(list.getByRole('button', { name: 'Task 1', exact: true })).toBeFocused();
  await expect(current).not.toBeInViewport();
  await page.keyboard.press('End');
  await expect(last).toBeFocused();
  await page.getByTitle('Create a new task session.').press('Enter');
  await expect(current).toHaveText('＋ New Session');
  await expect(current).toBeInViewport({ ratio: 0.98 });
  await current.press('Tab');
  await expect(list.locator(':focus')).toHaveText('Delete session');
  await page.keyboard.press('Enter');
  await expect(list.locator('[aria-posinset="1"]')).toHaveAttribute('aria-setsize', '2999');
});

test('search follows visible Tab order, distinguishes duplicate filenames and leaves focus on Escape', async ({ page }) => {
  const search = await boot(page);
  const panel = page.locator('.search-panel');
  await search.fill('marker');
  await search.press('Tab');
  await expect(panel.getByRole('button', { name: 'Chat' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(panel.getByRole('button', { name: 'Files' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(search).toBeFocused();
  const rows = panel.getByRole('option');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('src');
  await search.press('ArrowDown');
  const selected = panel.getByRole('option', { selected: true });
  await expect(selected).toContainText('tests');
  await expect(search).toHaveAttribute('aria-activedescendant', (await selected.getAttribute('id'))!);
  for (let i = 0; i < 4; i++) await page.keyboard.press('Tab');
  await expect(panel.getByRole('button', { name: 'Name', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('marker.md');
  await search.press('Tab');
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(search).toBeFocused();
  await search.press('ArrowDown');
  await expect(panel).toBeVisible();
  const switcher = page.getByRole('button', { name: 'Switch or manage recent workspace projects.' });
  await switcher.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Recent Projects' })).toBeVisible();
  await expect(panel).toBeHidden();
});

test('IME and modified Enter leave search open, then a session switch jumps only in the new history', async ({ page }) => {
  const search = await boot(page, 'zh-CN');
  await page.setViewportSize({ width: 683, height: 410 });
  const panel = page.locator('.search-panel');
  await expect(search).toBeInViewport({ ratio: 0.99 });
  await search.fill('甲');
  const selected = panel.getByRole('option', { selected: true });
  await expect(selected).toContainText('North');
  await search.dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true });
  await search.dispatchEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true });
  await search.press('Control+Enter');
  await expect(panel).toBeInViewport({ ratio: 0.99 });
  await search.press('ArrowUp');
  await expect(selected).toContainText('marker 49');
  await expect(selected).toBeInViewport();
  await page.getByRole('button', { name: 'South', exact: true }).press('Enter');
  await expect(panel).toBeHidden();
  await search.focus();
  await expect(selected).toContainText('South 甲 marker 0');
  await search.press('Enter');
  await expect(page.locator('[data-window-item][data-message-id="South-0"]')).toBeInViewport();
  await expect(page.locator('[data-window-item][data-message-id^="North-"]')).toHaveCount(0);
});

async function openFirstPreview(page: Page) {
  await page.getByRole('searchbox').first().fill('marker');
  const panel = page.locator('.search-panel');
  await panel.getByRole('button', { name: 'Files' }).click();
  await panel.getByRole('option').first().click();
  const preview = page.getByRole('textbox', { name: 'Code Preview' });
  await expect(preview).toBeVisible();
  return preview;
}

test('choosing or creating a session leaves a code preview without closing its tab or losing drafts', async ({ page }) => {
  await boot(page);
  const input = page.locator('.chat-input-box textarea');
  const code = page.getByRole('button', { name: 'marker.md', exact: true });
  const session = page.getByRole('button', { name: 'Session', exact: true });
  const north = page.getByRole('button', { name: 'North', exact: true });
  await input.fill('North draft');
  await openFirstPreview(page);
  await north.press('Enter');
  await expect(input).toHaveValue('North draft');
  await expect(session).toHaveAttribute('aria-pressed', 'true');
  await code.press('Enter');
  await expect(code).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'South', exact: true }).press('Enter');
  await expect(page.locator('[data-message-id="South-59"]').first()).toBeVisible();
  await input.fill('South draft');
  await code.press('Enter');
  await page.getByRole('button', { name: '＋ New Session', exact: true }).press('Enter');
  await expect(input).toHaveValue('');
  await expect(code).toHaveAttribute('aria-pressed', 'false');
  await north.press('Enter');
  await expect(input).toHaveValue('North draft');
  await page.getByRole('button', { name: 'South', exact: true }).press('Enter');
  await expect(input).toHaveValue('South draft');
  await page.getByRole('button', { name: /Close the current code preview tab/ }).press('Enter');
  await expect(code).toHaveCount(0);
  await expect(session).toBeFocused();
});

test('a failed history load leaves the preview in place and selecting the same session retries', async ({ page }) => {
  await boot(page);
  const preview = await openFirstPreview(page);
  await page.evaluate(() => {
    let failed = false;
    window.__CODEPAPR_E2E__.setHandler('load_session_messages', () => {
      if (!failed) {
        failed = true;
        throw new Error('Fixture read failed');
      }
      return {
        messagesJson: JSON.stringify([{ id: 'recovered', role: 'user', content: 'Recovered history', timestamp: 1 }]),
        revision: 'a'.repeat(64),
      };
    });
  });
  const south = page.getByRole('button', { name: 'South', exact: true });
  await south.press('Enter');
  await expect(page.getByText(/Select the session again to retry/)).toBeVisible();
  await expect(preview).toBeVisible();
  await south.press('Enter');
  await expect(page.locator('[data-message-id="recovered"]').first()).toBeVisible();
  await expect(preview).toHaveCount(0);
});

test('opening a session from a preview keeps the running Worker and its reply in the original session', async ({ page }) => {
  const { input, prompts, finish } = await openStreamingChat(page);
  await input.fill('Original draft');
  await page.evaluate(() => {
    const mock = window.__CODEPAPR_E2E__;
    mock.setHandler('search_workspace_text', ({ query }) => ({
      query, matches: [{ path: 'sample.txt', line: 1, column: 1, preview: 'marker' }],
    }));
    mock.setHandler('read_text_file', ({ relativePath }) => ({ path: relativePath, content: 'marker', bytes: 6 }));
  });
  const preview = await openFirstPreview(page);
  await page.getByRole('button', { name: '＋ New Session', exact: true }).press('Enter');
  await expect(input).toHaveValue('');
  await input.fill('Second draft');
  await finish();
  await expect(page.getByText('Idle', { exact: true }).first()).toBeVisible();
  await expect(input).toHaveValue('Second draft');
  const reply = page.getByText('Complete turn 1.', { exact: true });
  await expect(reply).toHaveCount(0);
  await page.getByRole('button', { name: 'sample.txt', exact: true }).press('Enter');
  await expect(preview).toBeVisible();
  await page.getByRole('button', { name: 'Start first turn', exact: true }).press('Enter');
  await expect(reply).toBeVisible();
  await expect(input).toHaveValue('Original draft');
  expect(await prompts()).toHaveLength(1);
});
