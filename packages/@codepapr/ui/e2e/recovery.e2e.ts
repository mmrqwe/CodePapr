import { expect, test, type Page } from './fixtures';
import { tauriMockInitScript } from './tauriMock';

async function boot(page: Page, failures = 0) {
  await page.route('https://**/*', route => route.abort());
  await page.addInitScript(`${tauriMockInitScript}
    (() => {
      const mock = window.__CODEPAPR_E2E__;
      const recentWorkspaces = ['alpha', 'beta'].map((name, i) => ({
        name, path: '/fixture/' + name, lastOpenedAt: 200 - i, pinned: false,
      }));
      const settings = {
        lang: 'en', apiMode: 'local', model: 'fixture', recentWorkspaces, followSystem: false, themeMode: 'light',
      };
      if (${failures > 0}) mock.setHandler('cache_get', ({ key }) => key === 'ui.theme'
        ? JSON.stringify({ mode: 'dark', dark: 'nord', light: 'paper-light', followSystem: false }) : null);
      let attempts = 0;
      const projects = [];
      let release;
      mock.setHandler('load_app_settings', () => {
        if (attempts++ < ${failures}) throw new Error('fixture settings busy');
        return { settingsJson: JSON.stringify(settings), revision: '1' };
      });
      mock.setHandler('load_sessions', async ({ workspacePath }) => {
        projects.push(workspacePath);
        if (${failures > 0} || workspacePath.endsWith('/beta')) {
          await new Promise(resolve => { release = resolve; });
        }
        return { sessionsJson: '[]' };
      });
      mock.setHandler('fixture-state', () => ({ attempts, projects }));
      mock.setHandler('fixture-release', () => release());
      mock.setHandler('load_all_project_meta', () => ({ metaJson: '{}' }));
      mock.setHandler('load_project_state', () => ({ stateJson: null }));
      mock.setHandler('snapshot_ensure', () => ({ ready: true }));
      mock.setHandler('save_message_batch', () => ({ revision: 'b'.repeat(64) }));
      mock.setHandler('list_workspace_files', () => ({ root: '', entries: [], truncated: false }));
      mock.setHandler('list_background_processes', () => []);
    })();`);
  await page.goto('/');
}

const state = (page: Page) => page.evaluate(() => window.__TAURI_INTERNALS__.invoke<{
  attempts: number; projects: string[];
}>('fixture-state'));
const release = (page: Page) => page.evaluate(() => window.__TAURI_INTERNALS__.invoke('fixture-release'));
const switcher = (page: Page) => page.getByRole('button', { name: 'Switch or manage recent workspace projects.' });
const draft = (page: Page) => page.locator('.chat-input-box textarea');

test('retrying setup keeps the temporary composer unavailable until project history arrives', async ({ page }) => {
  await boot(page, 1);
  await page.getByRole('dialog').getByRole('button', { name: /重试|Retry/ }).press('Enter');
  await expect.poll(() => state(page).then(snapshot => snapshot.projects)).toEqual(['/fixture/alpha']);
  await expect(page.getByText('Loading project...', { exact: true }).first()).toBeVisible();
  await expect(draft(page)).toHaveCount(0);
  await release(page);
  await expect(switcher(page)).toHaveText('alpha');
  await expect(draft(page)).toBeEditable();
});

test('after skipping setup, retry from Settings never swaps an offline draft for a recent project', async ({ page }) => {
  await boot(page, 2);
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /跳过|Skip/ }).press('Enter');
  await draft(page).fill('offline text');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'nord');
  await page.getByRole('button', { name: /^设置$|^Settings$/ }).first().press('Enter');
  const retry = dialog.getByRole('button', { name: /重试|Retry/ });
  await expect(retry).toBeFocused();
  await retry.press('Enter');
  await expect.poll(() => state(page).then(snapshot => snapshot.attempts)).toBe(2);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'nord');
  await expect(retry).toBeFocused();
  await retry.press('Enter');
  await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'paper-light');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(draft(page)).toHaveValue('offline text');
  expect(await state(page)).toEqual({ attempts: 3, projects: [] });
});

test('Escape during a stalled retry keeps the offline draft when the read eventually succeeds', async ({ page }) => {
  await boot(page, 1);
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await page.evaluate(() => {
    const mock = window.__CODEPAPR_E2E__;
    mock.setHandler('load_app_settings', () => new Promise(resolve => {
      mock.setHandler('fixture-release', () => resolve({
        settingsJson: JSON.stringify({ apiMode: 'local', model: 'fixture', lang: 'en' }),
        revision: '1',
      }));
    }));
  });
  await dialog.getByRole('button', { name: /重试|Retry/ }).press('Enter');
  await expect(dialog.getByRole('button', { name: /重试中|Retrying/ })).toHaveAttribute('aria-busy', 'true');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await draft(page).fill('working offline');
  await release(page);
  await page.getByRole('button', { name: /^设置$|^Settings$/ }).first().press('Enter');
  await expect(dialog.getByRole('button', { name: /重试|Retry/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(draft(page)).toHaveValue('working offline');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'nord');
});

test('reselecting an empty project or cancelling an in-flight switch preserves the first draft', async ({ page }) => {
  await boot(page);
  const opener = switcher(page);
  await expect(opener).toHaveText('alpha');
  await draft(page).fill('unsent');
  const dialog = page.getByRole('dialog', { name: 'Recent Projects' });
  await opener.press('Enter');
  await dialog.getByRole('button', { name: /\/fixture\/alpha/ }).press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(draft(page)).toHaveValue('unsent');
  await opener.press('Enter');
  await dialog.getByRole('button', { name: /\/fixture\/beta/ }).press('Enter');
  const warning = page.getByRole('dialog', { name: /^Switch Project/ });
  await expect(warning).toContainText('drafts');
  await warning.getByRole('button', { name: 'Switch Project' }).press('Enter');
  await expect.poll(() => state(page).then(snapshot => snapshot.projects)).toEqual(['/fixture/alpha', '/fixture/beta']);
  await expect(dialog.getByRole('status')).toContainText('beta');
  const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
  await release(page);
  await expect(draft(page)).toHaveValue('unsent');
  await expect(opener).toHaveText('alpha');
});

test('choosing a folder directly from an empty workbench still protects offline input', async ({ page }) => {
  await boot(page, 1);
  await page.getByRole('dialog').getByRole('button', { name: /跳过|Skip/ }).press('Enter');
  await draft(page).fill('unsent without a project');
  await page.evaluate(() => {
    const mock = window.__CODEPAPR_E2E__;
    let picks = 0;
    mock.setHandler('plugin:dialog|open', () => { picks++; return '/fixture/alpha'; });
    mock.setHandler('fixture-picks', () => picks);
  });
  await page.getByRole('button', { name: /^(选择文件夹|Select Folder)$/ }).press('Enter');
  const warning = page.getByRole('dialog', { name: /切换项目|Switch Project/ });
  await expect(warning).toContainText(/草稿|drafts/);
  await page.keyboard.press('Escape');
  await expect(warning).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(draft(page)).toHaveValue('unsent without a project');
  expect(await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('fixture-picks'))).toBe(1);
  expect((await state(page)).projects).toEqual([]);
});

test('closing a project asks before cancelling a file that is still being read', async ({ page }) => {
  await boot(page);
  await expect(switcher(page)).toHaveText('alpha');
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function () {
      if (this.name !== 'pending.txt') return read.call(this);
      return new Promise(resolve => {
        window.__CODEPAPR_E2E__.setHandler('fixture-release', () => resolve(new TextEncoder().encode('attached text').buffer));
      });
    };
  });
  const choose = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Attach files or images' }).click();
  await (await choose).setFiles({ name: 'pending.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture') });
  await expect(page.getByText('Reading attachments…')).toBeVisible();
  await switcher(page).press('Enter');
  await page.getByRole('button', { name: 'Close Current Project' }).press('Enter');
  const warning = page.getByRole('dialog', { name: /^Close Current Project/ });
  await expect(warning).toContainText('attachments');
  await warning.getByRole('button', { name: 'Cancel' }).press('Enter');
  await page.keyboard.press('Escape');
  await release(page);
  await expect(page.getByText('pending.txt', { exact: true })).toBeVisible();
  await expect(switcher(page)).toHaveText('alpha');
});
