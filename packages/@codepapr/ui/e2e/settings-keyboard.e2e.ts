import { expect, test, type Page } from './fixtures';
import { tauriMockInitScript } from './tauriMock';

async function boot(page: Page, onboarding = false) {
  await page.route('https://**/*', route => route.abort());
  await page.addInitScript(`${tauriMockInitScript}
    (() => {
      const mock = window.__CODEPAPR_E2E__;
      const recentWorkspaces = Array.from({ length: 10 }, (_, i) => ({
        name: 'Test project ' + i, path: '/fixture/project-' + i, lastOpenedAt: 2000 - i, pinned: false,
      }));
      const model = 'local-' + 'q'.repeat(112) + '-latest';
      const profile = {
        id: 'primary', name: 'Studio' + 'X'.repeat(78), apiMode: 'local', model, apiKey: '',
        apiFormat: 'openai', baseURL: 'https://fixture.invalid/v1',
      };
      const settings = ${onboarding} ? { lang: 'en', apiMode: 'deepseek', apiKey: '' }
        : { lang: 'en', primaryProfileId: profile.id, fastProfileId: profile.id, fastModelEnabled: true,
            modelProfiles: [profile], recentWorkspaces };
      mock.setHandler('load_app_settings', () => ({
        settingsJson: sessionStorage.getItem('fixtureSavedSettings') ?? JSON.stringify(settings),
        revision: sessionStorage.getItem('fixtureSavedSettings') ? '3' : '1',
      }));
      mock.setHandler('set_recent_workspaces', ({ workspacesJson }) => ({ settingsJson: JSON.stringify({
        recentWorkspaces: JSON.parse(workspacesJson),
      }) }));
      mock.setHandler('ensure_default_project', () => ({ path: recentWorkspaces[0].path }));
      mock.setHandler('load_sessions', () => ({ sessionsJson: '[]' }));
      mock.setHandler('load_archived_sessions', () => ({ sessionsJson: '[]' }));
      mock.setHandler('load_all_project_meta', () => ({ metaJson: '{}' }));
      mock.setHandler('load_project_state', () => ({ stateJson: null }));
      mock.setHandler('snapshot_ensure', () => ({ ready: true }));
      mock.setHandler('list_background_processes', () => []);
      mock.setHandler('list_workspace_files', () => ({ root: '', entries: [], truncated: false }));
      mock.setHandler('papr_get_app_settings', () => ({ defaultLocal: 'none', defaultNetwork: false, appOverrides: {} }));
      mock.setHandler('mcp_status', () => []);
      mock.setHandler('save_app_settings', () => { throw new Error('Fixture storage unavailable'); });
    })();`);
  await page.goto('/');
}

test.describe('scaled desktop', () => {
  test.use({ viewport: { width: 683, height: 384 }, deviceScaleFactor: 2 });

  test('recent projects keep controls, focus and keyboard navigation inside the dialog', async ({ page }) => {
    await boot(page);
    const opener = page.getByRole('button', { name: 'Switch or manage recent workspace projects.' });
    await opener.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Recent Projects' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toBeInViewport({ ratio: 0.99 });
    const choose = dialog.getByRole('button', { name: 'Open other folder' });
    await expect(choose).toBeInViewport({ ratio: 0.99 });
    await expect(dialog.getByRole('button', { name: /\/fixture\/project-0/ }).first()).toBeFocused();
    await page.keyboard.press('Tab');
    const pin = dialog.getByRole('button', { name: /^Pin\b/ }).first();
    await expect(pin).toBeFocused();
    await expect(pin.locator('..')).toHaveCSS('opacity', '1');
    await page.keyboard.press('Tab');
    const remove = dialog.getByRole('button', { name: /^Remove from list/ }).first();
    await expect(remove).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog.getByText('/fixture/project-0', { exact: true })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: /\/fixture\/project-1\b/ }).first()).toBeFocused();
    const last = dialog.getByRole('button', { name: 'Pin · Test project 9', exact: true });
    await last.press('Enter');
    const pinned = dialog.getByRole('button', { name: 'Unpin · Test project 9', exact: true });
    await expect(pinned).toBeFocused();
    await expect(pinned).toBeInViewport({ ratio: 0.99, timeout: 1000 });
    await page.keyboard.press('Enter');
    await expect(last).toBeFocused();
    await expect(last).toBeInViewport({ ratio: 0.99, timeout: 1000 });
    await choose.press('Tab');
    await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
  });

  test('the nested license reader follows the draft language and is keyboard scrollable', async ({ page }) => {
    await boot(page);
    await page.getByRole('button', { name: 'Settings', exact: true }).first().press('Enter');
    await page.getByRole('combobox', { name: 'Language', exact: true }).selectOption('zh-TW');
    const opener = page.getByRole('button', { name: '檢視第三方授權' });
    await opener.press('Enter');
    const dialog = page.getByRole('dialog').last();
    await expect(dialog).toHaveAccessibleName('第三方授權');
    await dialog.getByRole('button').last().press('Tab');
    const reading = dialog.getByRole('region');
    await expect(reading).toBeFocused();
    await page.keyboard.press('PageDown');
    await expect.poll(() => reading.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await dialog.getByRole('button', { name: /^reqwest/ }).press('Enter');
    await expect(reading).toHaveAccessibleName('reqwest');
    await expect(reading).toHaveJSProperty('scrollTop', 0);
    await page.keyboard.down('Escape');
    await expect(opener).toBeFocused();
    // An OS key repeat lands on the parent after the nested dialog restores focus.
    await page.keyboard.down('Escape');
    await page.keyboard.up('Escape');
    await expect(opener).toBeFocused();
    await expect(page.getByRole('combobox', { name: '介面語言' })).toHaveValue('zh-TW');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('all settings tabs and model actions fit when using long profile and model names', async ({ page }) => {
    await boot(page);
    const opener = page.getByRole('button', { name: 'Settings', exact: true }).first();
    await opener.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
    const tabs = dialog.locator('.grid-cols-9 > button');
    await expect(tabs).toHaveCount(9);
    const clipped = await tabs.evaluateAll(buttons => buttons.filter(button => {
      const label = button.firstElementChild!;
      return label.scrollWidth > label.clientWidth + 1;
    }).map(button => button.textContent));
    expect.soft(clipped).toEqual([]);
    for (const tab of await tabs.all()) {
      await tab.press('Enter');
      const label = await tab.textContent();
      await expect(tab).toHaveAttribute('aria-pressed', 'true');
      const body = dialog.locator('fieldset').first();
      const metrics = await body.evaluate(panel => ({
        scroll: panel.scrollWidth - panel.clientWidth,
        offset: panel.scrollTop,
        height: panel.clientHeight,
        children: [...panel.querySelectorAll('aside, main')].map(el => el.scrollWidth - el.clientWidth),
      }));
      expect.soft(metrics.scroll, label!).toBeLessThanOrEqual(2);
      expect.soft(metrics.offset, label!).toBe(0);
      expect.soft(metrics.height, label!).toBeGreaterThan(100);
      expect.soft(Math.max(0, ...metrics.children), label!).toBeLessThanOrEqual(2);
      if (label === 'MCP') {
        expect.soft(await body.locator('main').evaluate(el => el.clientHeight)).toBeGreaterThan(90);
        const reset = body.locator('main').getByRole('button', { name: 'Reset preset' });
        expect.soft(await reset.evaluate(el => el.clientWidth)).toBeGreaterThan(86);
      }
      if (label === 'LLM') {
        const primary = dialog.getByRole('combobox', { name: 'Primary Model' });
        expect.soft(await primary.evaluate(el => el.clientWidth)).toBeGreaterThan(160);
        const edit = dialog.getByRole('button', { name: /^Edit Profile · Studio/ });
        await edit.press('Enter');
        const nested = dialog.getByRole('dialog');
        await expect(nested).toBeVisible();
        await expect.soft(nested.locator(':focus')).toBeInViewport({ ratio: 0.98, timeout: 1000 });
        const content = nested.locator(':scope > div').first();
        expect.soft(await content.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(2);
        await page.keyboard.press('Escape');
        await expect(edit).toBeFocused();
      }
      await body.evaluate(panel => { panel.scrollTop = panel.scrollHeight; });
      await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeInViewport({ ratio: 0.99 });
    }
    await page.keyboard.press('Escape');
    await expect(opener).toBeFocused();
  });

  test('model limits stay editable by keyboard when switching from official Claude to a relay', async ({ page }) => {
    await boot(page);
    await page.getByRole('button', { name: 'Settings', exact: true }).first().press('Enter');
    await page.getByRole('button', { name: 'LLM', exact: true }).press('Enter');
    const rounds = page.getByRole('spinbutton', { name: 'Max Tool Rounds' });
    await rounds.fill('');
    await expect(rounds).toHaveValue('');
    await rounds.pressSequentially('20');
    await rounds.press('ArrowUp');
    await expect(rounds).toHaveValue('21');
    const edit = page.getByRole('button', { name: 'Primary Model · Edit Profile' });
    await edit.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Edit Model Profile' });
    await dialog.getByRole('button', { name: 'Custom API Endpoint' }).press('Enter');
    await dialog.getByLabel('API Format').selectOption('claude');
    const url = dialog.getByLabel('API Base URL');
    await url.fill('https://api.anthropic.com/v1');
    await dialog.getByLabel('Model Name', { exact: true }).fill('claude-opus-5');
    const toggle = dialog.getByRole('checkbox', { name: /Thinking Mode/ });
    await toggle.check();
    await toggle.press('Tab');
    const effort = dialog.getByRole('combobox', { name: 'Reasoning Effort', exact: true });
    await expect(effort).toBeFocused();
    await expect(effort).toBeInViewport({ ratio: 0.99 });
    await expect(dialog.getByRole('slider', { name: 'Top P' })).toBeDisabled();
    await url.fill('https://relay.invalid/v1');
    await toggle.press('Tab');
    const budget = dialog.getByRole('spinbutton', { name: 'Thinking Budget (tokens)' });
    await expect(budget).toBeFocused();
    await expect(budget).toBeInViewport({ ratio: 0.99 });
    await expect(dialog.getByRole('slider', { name: 'Top P' })).toBeEnabled();
    await budget.fill('');
    await budget.pressSequentially('1450');
    await budget.press('ArrowUp');
    await expect(budget).toHaveValue('1451');
    await dialog.getByRole('button', { name: 'Save Profile' }).press('Enter');
    await expect(edit).toBeFocused();
    await edit.press('Enter');
    await expect(budget).toHaveValue('1451');
  });

  test('a conflicting model edit can be resolved and saved without leaving the keyboard', async ({ page }) => {
    await boot(page);
    const opener = page.getByRole('button', { name: 'Settings', exact: true }).first();
    await opener.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
    await dialog.getByRole('button', { name: 'LLM', exact: true }).press('Enter');
    await dialog.getByRole('button', { name: /^Edit Profile · Studio/ }).press('Enter');
    const nested = dialog.getByRole('dialog');
    await nested.getByRole('textbox', { name: 'Profile Name' }).fill('Studio draft');
    await nested.getByLabel('API Key', { exact: true }).fill('q9r');
    await nested.getByRole('button', { name: 'Save Profile', exact: true }).press('Enter');
    await expect(nested).toBeHidden();
    await page.evaluate(async () => {
      const mock = window.__CODEPAPR_E2E__;
      const initial = await window.__TAURI_INTERNALS__.invoke('load_app_settings') as { settingsJson: string };
      const latest = JSON.parse(initial.settingsJson);
      latest.modelProfiles[0].name = 'Studio remote';
      latest.agentToolProfile = 'minimal';
      mock.setHandler('load_app_settings', () => ({ settingsJson: JSON.stringify(latest), revision: '2' }));
      mock.setHandler('save_app_settings', ({ expectedRevision, settingsJson }) => {
        if (expectedRevision !== '2') throw new Error('settings-revision-conflict');
        sessionStorage.setItem('fixtureSavedSettings', settingsJson);
        return { revision: '3' };
      });
    });
    const save = dialog.getByRole('button', { name: 'Save', exact: true });
    await save.press('Enter');
    const merge = dialog.getByRole('button', { name: 'Merge latest settings' });
    await expect(merge).toBeFocused();
    await expect(merge).toBeInViewport({ ratio: 0.98 });
    await page.keyboard.press('Enter');
    const mine = dialog.getByRole('button', { name: 'Keep my conflicting edits' });
    await expect(mine).toBeFocused();
    await expect(mine).toBeInViewport({ ratio: 0.98 });
    await page.keyboard.press('Enter');
    await expect(save).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();

    await page.reload();
    await opener.press('Enter');
    await expect(dialog.getByRole('combobox', { name: 'Agent tools' })).toHaveValue('minimal');
    await dialog.getByRole('button', { name: 'LLM', exact: true }).press('Enter');
    await expect(dialog.getByRole('button', { name: 'Edit Profile · Studio draft' })).toBeVisible();
    await expect(dialog).not.toContainText('q9r');
    await mockProfileCheck(page);
    const check = dialog.getByRole('button', { name: 'Test Connection · Primary Model' });
    await check.press('Enter');
    await expect(dialog.getByRole('status')).toHaveText('Connection OK');
    await expect(check).toBeFocused();
  });

  test('an in-flight search check keeps focus and cannot enable an untested address', async ({ page }) => {
    await boot(page);
    await page.evaluate(() => {
      const mock = window.__CODEPAPR_E2E__;
      let finish!: () => void;
      mock.setHandler('test_searxng_connection', () => new Promise(resolve => {
        finish = () => resolve({ ok: true, message: 'Old address worked' });
      }));
      mock.setHandler('fixture_finish_search', () => finish());
    });
    await page.getByRole('button', { name: 'Settings', exact: true }).first().press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
    await dialog.getByRole('button', { name: 'Search', exact: true }).press('Enter');
    const address = dialog.getByRole('textbox', { name: 'SearXNG Service URL' });
    await address.fill('https://old.test');
    await address.press('Tab');
    const probe = dialog.getByRole('button', { name: 'Test Connection', exact: true });
    await expect(probe).toBeFocused();
    await page.keyboard.press('Enter');
    const running = dialog.locator('button[aria-busy="true"]');
    await expect(running).toBeDisabled();
    await expect(running).toBeFocused({ timeout: 1000 });
    await page.keyboard.press('Shift+Tab');
    await expect(address).toBeFocused();
    await address.fill('https://other.test');
    await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('fixture_finish_search'));
    await expect(probe).toBeEnabled();
    await expect(dialog.getByText('Old address worked')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Enable now' })).toHaveCount(0);
  });

  test('quick setup retains focus and its retry feedback at high scaling', async ({ page }) => {
    await boot(page, true);
    const welcome = page.getByRole('dialog', { name: 'Welcome to CodePapr' });
    const key = welcome.getByLabel('DeepSeek API Key', { exact: true });
    await expect(key).toBeFocused();
    await key.fill('test-only');
    await key.press('Enter');
    await expect(welcome.getByRole('alert')).toBeVisible();
    await expect(key).toBeFocused();
    await expect(key).toBeInViewport({ ratio: 0.99 });
    await expect(welcome.getByRole('alert')).toBeInViewport();
    await welcome.getByRole('button', { name: /OpenAI/ }).press('Enter');
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
    await expect(settings.getByRole('button', { name: 'LLM', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(settings).toBeHidden();
  });
});

/** Exercise the desktop HTTP bridge entirely with in-page fixture responses. */
async function mockProfileCheck(page: Page) {
  await page.evaluate(() => {
    const mock = window.__CODEPAPR_E2E__;
    const url = 'https://fixture.invalid/v1/chat/completions';
    type Request = { clientConfig: { url: string; headers: [string, string][] } };
    let valid = false;
    mock.setHandler<Request>('plugin:http|fetch', ({ clientConfig }) => {
      valid = clientConfig.url === url && new Headers(clientConfig.headers).get('authorization') === 'Bearer q9r';
      return 5;
    });
    mock.setHandler('plugin:http|fetch_send', () => ({
      rid: 6, status: valid ? 200 : 400, statusText: valid ? 'OK' : 'Bad Request', url,
      headers: [['content-type', 'application/json']],
    }));
    let sent = false;
    mock.setHandler('plugin:http|fetch_read_body', () => {
      if (sent) return [1];
      sent = true;
      const choices = [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }];
      return [...new TextEncoder().encode(JSON.stringify({ choices })), 0];
    });
  });
}

test.describe('minimum logical window at 150%', () => {
  test.use({ viewport: { width: 1000, height: 680 }, deviceScaleFactor: 1.5 });

  test('a rejected settings save remains keyboard accessible without losing the draft', async ({ page }) => {
    await boot(page);
    await page.evaluate(() => {
      const mock = window.__CODEPAPR_E2E__;
      let fail!: () => void;
      mock.setHandler('save_app_settings', () => new Promise((_, reject) => {
        fail = () => reject(new Error('Fixture settings storage busy'));
      }));
      mock.setHandler('fixture_fail_settings', () => fail());
    });
    const opener = page.getByRole('button', { name: 'Settings', exact: true }).first();
    await opener.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
    await expect(dialog.getByRole('button', { name: 'General', exact: true })).toBeFocused();
    const tools = dialog.getByRole('combobox', { name: 'Agent tools' });
    await tools.selectOption('minimal');
    const save = dialog.getByRole('button', { name: 'Save', exact: true });
    await save.press('Enter');
    await expect(dialog).toHaveAttribute('aria-busy', 'true');
    await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('fixture_fail_settings'));
    await expect(dialog.getByRole('alert')).toContainText('Fixture settings storage busy');
    await expect(tools).toHaveValue('minimal');
    await expect(save).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
  });
});
