import { expect, test, type Page } from './fixtures';
import { openStreamingChat } from './streamingChat';
import { tauriMockInitScript } from './tauriMock';

test.use({ viewport: { width: 683, height: 384 }, deviceScaleFactor: 2 });

async function checkToolbar(page: Page, settings: string, about: string, empty: string) {
  const input = page.getByRole('searchbox');
  const top = await page.getByRole('button', { name: settings, exact: true }).first().boundingBox();
  const last = await page.getByRole('button', { name: about, exact: true }).boundingBox();
  expect(top && last && Math.abs(top.y - last.y) < 2).toBe(true);
  await expect(input).toBeInViewport({ ratio: 1 });
  // A flex-centred message can extend above its scroll container and become unreachable.
  const summary = page.getByText(empty, { exact: true });
  await expect(summary).toBeInViewport({ ratio: 1 });
  expect(await summary.evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const text = range.getBoundingClientRect();
    const bounds = node.parentElement!.getBoundingClientRect();
    return text.top >= bounds.top - 1 && text.bottom <= bounds.bottom + 1;
  })).toBe(true);
}

test('changing languages updates keyboard commands, project paths and file search without a restart', async ({ page }) => {
  await page.addInitScript(`${tauriMockInitScript}
    (() => {
      const mock = window.__CODEPAPR_E2E__;
      const recentWorkspaces = ['a', 'b'].map((folder, index) => ({
        name: 'same', path: '/fixture/' + folder + '/same', lastOpenedAt: 20 - index, pinned: false,
      }));
      let settingsJson = sessionStorage.getItem('fixtureSettings') || JSON.stringify({
        lang: 'en', apiMode: 'local', model: 'fixture', recentWorkspaces,
      });
      mock.setHandler('load_app_settings', () => ({ settingsJson }));
      mock.setHandler('save_app_settings', args => {
        settingsJson = args.settingsJson;
        sessionStorage.setItem('fixtureSettings', settingsJson);
        return { settingsJson };
      });
      mock.setHandler('load_sessions', () => ({ sessionsJson: '[]' }));
      mock.setHandler('load_archived_sessions', () => ({ sessionsJson: '[]' }));
      mock.setHandler('load_all_project_meta', () => ({ metaJson: '{}' }));
      mock.setHandler('load_project_state', () => ({ stateJson: null }));
      mock.setHandler('snapshot_ensure', () => ({ ready: true }));
      mock.setHandler('list_background_processes', () => []);
      mock.setHandler('list_workspace_files', ({relativePath}) => ({
        root: '', truncated: false,
        entries: relativePath === '.CodePapr/commands'
          ? [{ path: relativePath + '/review.md', name: 'review.md', kind: 'file' }] : [],
      }));
      mock.setHandler('read_text_file', ({ relativePath }) => ({
        content: relativePath === '.CodePapr/commands/review.md'
          ? '---\\ndescription: Custom review\\nexample: /review report.md\\nmodel: custom-model\\n---\\nReview the report' : '',
      }));
      mock.setHandler('search_workspace_text', ({query}) => ({
        query, matches: [{path:'readme.md', line:1, column:1, preview:query}], truncated:false, skippedFiles:2,
      }));
    })();`);
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Switch or manage recent workspace projects.' })).toHaveText('same');
  await checkToolbar(page, 'Settings', 'About', 'No running processes');
  await page.getByRole('button', { name: 'Settings', exact: true }).first().press('Enter');
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: 'Language', exact: true }).selectOption('zh-TW');
  await expect(dialog.getByRole('button', { name: '重設目前分頁' })).toHaveAttribute('title', '重設目前分頁');
  const save = dialog.getByRole('button', { name: '儲存', exact: true });
  await expect(save).toHaveAttribute('title', /^儲存目前的設定/);
  await save.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-TW');
  await checkToolbar(page, '設定', '關於', '暫無背景程序');
  await expect(page.getByRole('separator', { name: '調整左側欄寬度' })).toHaveAttribute('aria-keyshortcuts', /ArrowLeft/);

  const switcher = page.getByRole('button', { name: '切換或管理最近開啟的專案。' });
  await switcher.press('Enter');
  await expect(dialog).toHaveAccessibleName('最近專案');
  const pins = dialog.getByRole('button', { name: '置頂 · same', exact: true });
  await expect(pins).toHaveCount(2);
  await expect(pins.first()).toHaveAccessibleDescription('/fixture/a/same');
  await expect(pins.last()).toHaveAccessibleDescription('/fixture/b/same');
  await page.keyboard.press('Escape');
  await expect(switcher).toBeFocused();

  const search = page.getByRole('searchbox', { name: '搜尋…' });
  await search.fill('字串');
  await page.getByRole('button', { name: '檔案', exact: true }).press('Enter');
  await expect(page.getByRole('status').filter({ hasText: '找到 1 筆結果' })).toBeVisible();
  await expect(search).toHaveAccessibleDescription(/Enter 前往.*Esc 關閉/);
  await expect(page.getByText(/已略過 2 個/)).toBeVisible();
  await search.press('Escape');
  await expect(search).toBeFocused();
  const input = page.locator('.chat-input-box textarea');
  await input.fill('/review');
  await expect(page.getByRole('option', { name: /Custom review/ })).toHaveCount(1);
  await expect(page.getByText('/review report.md', { exact: true })).toBeVisible();
  await expect(page.getByText('模型 · custom-model', { exact: true })).toBeVisible();
  await input.fill('/goal');
  await expect(page.getByText(/Ask 不支援。Plan 等其他模式/)).toBeVisible();
  await input.fill('');
  await page.getByRole('button', { name: '設定', exact: true }).first().press('Enter');
  await dialog.getByRole('combobox', { name: '介面語言' }).selectOption('zh-CN');
  await dialog.getByRole('button', { name: '保存', exact: true }).press('Enter');
  await expect(dialog).toHaveCount(0);
  await checkToolbar(page, '设置', '关于', '暂无后台进程');
  await page.reload();
  await expect(page.getByRole('searchbox', { name: '搜索…' })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
});

test('running status leaves search and About on the first row at the minimum width', async ({ page }) => {
  const turn = await openStreamingChat(page);
  await page.setViewportSize({ width: 683, height: 384 });
  await expect(page.getByRole('status').filter({ hasText: /^Running$/ })).toBeVisible();
  await checkToolbar(page, 'Settings', 'About', 'No running processes');
  await turn.finish();
  await expect(page.getByRole('status').filter({ hasText: /^Idle$/ })).toBeVisible();
  await page.setViewportSize({ width: 1050, height: 720 });
  await page.locator('html').evaluate(node => { node.style.fontSize = '24px'; });
  for (const name of ['Folder', 'ProjectGraph', 'Apps', '＋ New Session']) {
    const tab = page.getByRole('button', { name, exact: true });
    await expect(tab).toBeInViewport({ ratio: 1 });
    expect(await tab.evaluate(node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return range.getBoundingClientRect().height <= parseFloat(getComputedStyle(node).lineHeight) + 1;
    }), name).toBe(true);
  }
});
