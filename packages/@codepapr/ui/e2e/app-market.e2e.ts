import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { tauriMockInitScript } from './tauriMock';

const app = {
  id: 'preview', name: 'Preview', title: '图像预览', titleEn: 'Preview', version: '2.1.0',
  descriptionEn: 'Inspect local image assets and compare file sizes.', tags: ['Images', 'Utilities'],
  directory: 'apps/preview', files: ['logo.png'], permissions: { network: false, local: 'read' },
  surface: { type: 'panel', width: 800, height: 560 }, icon: '🖼',
};
const manifest = JSON.stringify({ spec: 'papr/0.1', name: app.name, version: app.version, local: 'read' });
const registry = { apps: [
  app,
  { ...app, id: 'notes', name: 'Quick notes', title: '速记', kind: 'plugin', titleEn: 'Quick notes', tags: ['Writing'], icon: '✎',
    descriptionEn: 'Keep a short note next to your editor.' },
  { ...app, id: 'timer', name: 'Focus timer', title: '番茄钟', titleEn: 'Focus timer', tags: ['Utilities'], icon: '◷', descriptionEn: 'Plan focused work sessions.' },
] };

async function market(page: Page) {
  await page.route('https://raw.githubusercontent.com/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const headers = { 'Access-Control-Allow-Origin': '*' };
    if (path.endsWith('/registry.json')) return route.fulfill({ json: registry, headers });
    if (path.endsWith('/manifest.json')) return route.fulfill({ body: manifest, headers });
    if (path.endsWith('/index.html')) return route.fulfill({ body: '<html></html>', headers });
    if (path.endsWith('/logo.png')) return route.fulfill({ body: Buffer.from([137, 80, 78, 71, 0, 255]), headers });
    return route.abort();
  });
  await page.addInitScript(`${tauriMockInitScript}
    (() => {
      const mock = window.__CODEPAPR_E2E__;
      let installed = false;
      let lock = null;
      window.requests = [];
      mock.setHandler('load_app_settings', () => ({ settingsJson: JSON.stringify({
        lang: 'en', apiMode: 'local', model: 'test', followSystem: false, themeMode: 'light',
      }) }));
      mock.setHandler('ensure_default_project', () => ({ path: '/fixture/market' }));
      mock.setHandler('load_sessions', () => ({ sessionsJson: '[]' }));
      mock.setHandler('load_all_project_meta', () => ({ metaJson: '{}' }));
      mock.setHandler('load_archived_sessions', () => ({ sessionsJson: '[]' }));
      mock.setHandler('load_project_state', () => ({ stateJson: null }));
      mock.setHandler('list_background_processes', () => []);
      mock.setHandler('list_workspace_files', () => ({ entries: [], root: '', truncated: false }));
      mock.setHandler('papr_get_app_settings', () => ({ defaultLocal: 'none', defaultNetwork: false, appOverrides: {} }));
      mock.setHandler('scan_workspace_apps', ({ workspacePath }) => installed && workspacePath
        ? [{ app_id: 'preview', title: 'Preview', scope: 'workspace', manifest_json: ${JSON.stringify(manifest)} }]
        : []);
      mock.setHandler('read_text_file', () => {
        if (lock == null) throw new Error('os error 2');
        return { content: lock };
      });
      mock.setHandler('write_text_file', ({ content }) => { lock = content; });
      mock.setHandler('papr_install_app_files', ({ scope, files }) => {
        window.requests.push({ scope, bytes: files.find(f => f.relative_path === 'logo.png').content.base64 });
        if (window.requests.length === 1) throw new Error('Disk busy');
        installed = true;
        return '/fixture/market/.CodePapr/apps/preview';
      });
      mock.setHandler('papr_uninstall_app', ({ scope, removeData }) => {
        window.requests.push({ scope, removeData });
        installed = false;
      });
    })();
  `);
  await page.goto('/');
  await page.locator('button[title="Open settings"],button[aria-label="Open settings"]').first().click();
  await page.getByRole('button', { name: 'App', exact: true }).click();
  await page.getByRole('button', { name: 'Browse App Market' }).click();
  const dialog = page.getByRole('dialog', { name: 'App & Plugin Marketplace' });
  await expect(dialog.locator('article')).toHaveCount(3);
  return dialog;
}

test('market retries the original scope, installs binary files, and keeps data by default', async ({ page }) => {
  const dialog = await market(page);
  await dialog.getByRole('button', { name: 'Details · Preview' }).click();
  const detail = dialog.locator('aside');
  await detail.getByRole('button', { name: 'Install to Project' }).click();
  await expect(detail.getByRole('alert')).toContainText('Disk busy');
  await detail.getByRole('button', { name: 'Retry' }).click();
  await expect(detail.getByText('Manage copies')).toBeVisible();
  const remove = detail.getByRole('button', { name: 'Uninstall · Project' });
  await remove.click();
  const confirm = dialog.getByRole('dialog');
  await expect(confirm.getByRole('checkbox')).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(remove).toBeFocused();
  await remove.click();
  await confirm.getByRole('button', { name: 'Uninstall' }).click();
  await expect(detail.getByRole('button', { name: 'Install to Project' })).toBeVisible();
  expect(await page.evaluate(() => Reflect.get(window, 'requests'))).toEqual([
    { scope: 'workspace', bytes: 'iVBORwD/' },
    { scope: 'workspace', bytes: 'iVBORwD/' },
    { scope: 'workspace', removeData: false },
  ]);
});

test('market search covers translations and narrow details keep keyboard navigation in the dialog', async ({ page }) => {
  const dialog = await market(page);
  await page.setViewportSize({ width: 620, height: 610 });
  await dialog.getByRole('textbox').fill('图像');
  await expect(dialog.locator('article')).toHaveCount(1);
  const card = dialog.getByRole('button', { name: 'Details · Preview' });
  await card.click();
  await expect(dialog.getByRole('button', { name: 'Back to results' })).toBeFocused();
  await expect(dialog.getByRole('button', { name: 'Install to Project' })).toBeInViewport();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: 'Install Globally' })).toBeFocused();
  expect(await dialog.locator('aside').evaluate((panel) => panel.scrollWidth - panel.clientWidth)).toBe(0);
  await page.keyboard.press('Escape');
  await expect(card).toBeFocused();
  await dialog.getByRole('button', { name: 'Clear search' }).click();
  await dialog.getByRole('button', { name: 'Plugins', exact: true }).click();
  await expect(dialog.locator('article')).toHaveCount(1);
  await expect(dialog.locator('article')).toContainText('Quick notes');
});
