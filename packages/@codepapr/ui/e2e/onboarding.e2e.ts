import { expect, test, type Page } from './fixtures';
import { tauriMockInitScript } from './tauriMock';

test.use({ viewport: { width: 1000, height: 680 } });

async function boot(page: Page, options: { custom?: boolean; unreadable?: boolean; retry?: boolean; workspace?: boolean } = {}) {
  await page.addInitScript(`${tauriMockInitScript}
    (() => {
      const mock = window.__CODEPAPR_E2E__;
      const options = ${JSON.stringify(options)};
      const primary = { id: 'main', name: 'Main', apiMode: options.custom ? 'custom' : 'deepseek',
        apiFormat: 'openai', baseURL: options.custom ? 'https://example.invalid/v1' : '',
        model: 'my-model', apiKey: '' };
      const fast = { id: 'fast', name: 'Quick', apiMode: 'custom', apiFormat: 'response',
        baseURL: 'https://other.invalid/v1', model: 'other-model', apiKey: 'fixture-fast' };
      let settings = { lang: 'en', modelProfiles: [primary, fast], primaryProfileId: 'main', fastProfileId: 'fast' };
      let loads = 0, saves = 0;
      mock.setHandler('load_app_settings', () => {
        if (options.unreadable && loads++ === 0) throw new Error('fixture DB busy');
        return { settingsJson: JSON.stringify(settings) };
      });
      mock.setHandler('save_app_settings', ({settingsJson}) => {
        if (++saves === 1 && options.retry) throw new Error('fixture save failed');
        settings = JSON.parse(settingsJson);
        return { settingsJson };
      });
      mock.setHandler('open_browser_target', ({url}) => { window.testLink = url; });
      mock.setHandler('test-state', () => ({ settings, saves }));
      if (options.workspace) {
        mock.setHandler('ensure_default_project', () => ({ path:'/fixture/onboarding' }));
        mock.setHandler('load_sessions', () => ({ sessionsJson:'[]' }));
        mock.setHandler('load_all_project_meta', () => ({ metaJson:'{}' }));
        mock.setHandler('load_project_state', () => ({ stateJson:null }));
        mock.setHandler('snapshot_ensure', () => ({ ready:true }));
        mock.setHandler('list_background_processes', () => []);
        mock.setHandler('list_workspace_files', () => ({ root:'',entries:[],truncated:false }));
      }
    })();`);
  await page.goto('/');
}

async function state(page: Page) {
  return page.evaluate(() => window.__TAURI_INTERNALS__.invoke<{
    settings: { apiKey?: string; modelProfiles: { apiMode: string; apiKey: string }[] };
    saves: number;
  }>('test-state'));
}

test('quick setup uses the selected profile, saves on Enter and leaves the fast route intact', async ({ page }) => {
  await boot(page);
  const welcome = page.getByRole('dialog', { name: 'Welcome to CodePapr' });
  await expect(welcome).toBeVisible();
  const key = welcome.getByLabel('DeepSeek API Key', { exact: true });
  await expect(key).toBeFocused();
  await expect(welcome.getByRole('combobox')).toHaveValue('my-model');
  await welcome.getByRole('combobox').selectOption('deepseek-chat');
  await welcome.getByRole('combobox').selectOption('my-model');
  await expect(welcome.getByRole('button', { name: 'Save & start' })).toBeDisabled();
  await welcome.getByRole('button', { name: /get.*key/i }).click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'testLink'))).toBe('https://platform.deepseek.com/api_keys');
  await key.fill('  fixture-primary  ');
  await key.press('Enter');
  await expect(welcome).toHaveCount(0);
  const { settings } = await state(page);
  expect(settings.apiKey).toBe('fixture-primary');
  expect(settings.modelProfiles[1]).toMatchObject({ id: 'fast', apiMode: 'custom', apiFormat: 'response',
    baseURL: 'https://other.invalid/v1', model: 'other-model', apiKey: 'fixture-fast' });
});

test('other providers go directly to model settings at minimum width', async ({ page }) => {
  await boot(page);
  await page.getByRole('button', { name: /OpenAI/ }).click();
  await expect(page.getByText('Primary Model', { exact: true }).first()).toBeVisible();
  const tabs = page.getByRole('dialog').getByRole('button', { name: /^(General|Appearance|LLM|Search|MCP|Sub-Agents|LSP|Knowledge Graph|Advanced|App)$/ });
  await expect(tabs).toHaveCount(9);
  expect(await tabs.evaluateAll((els) => new Set(els.map((el) => el.getBoundingClientRect().top)).size)).toBe(1);
});

test('an incomplete custom profile does not trigger a DeepSeek replacement', async ({ page }) => {
  await boot(page, { custom: true });
  await expect(page.getByRole('button', { name: 'Configure', exact: true })).toHaveCount(1);
  await page.getByRole('button', { name: 'Configure', exact: true }).click();
  await expect(page.getByText('Primary Model', { exact: true }).first()).toBeVisible();
  expect((await state(page)).settings.modelProfiles[0].apiMode).toBe('custom');
});

test('failed settings load offers recovery without overwriting the saved profile', async ({ page }) => {
  await boot(page, { unreadable: true });
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  await page.getByRole('dialog').getByRole('button', { name: /重试|Retry/i }).click();
  await expect(page.getByLabel('DeepSeek API Key', { exact: true })).toBeFocused();
  expect((await state(page)).settings.modelProfiles[1].apiKey).toBe('fixture-fast');
});

test('failed save keeps the draft and allows a retry', async ({ page }) => {
  await boot(page, { retry: true });
  const dialog = page.getByRole('dialog');
  const key = dialog.getByLabel('DeepSeek API Key', { exact: true });
  await key.fill('fixture-primary');
  const save = dialog.getByRole('button', { name: 'Save & start' });
  await save.click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(key).toHaveValue('fixture-primary');
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect((await state(page)).saves).toBe(2);
});

test('Escape closes quick setup, the send button has a name and narrow panels do not overlap', async ({ page }) => {
  await boot(page, { workspace: true });
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Configure', exact: true })).toHaveCount(1);
  const heading = page.getByText('Background Processes', { exact: true });
  const count = await heading.locator('..').getByText('0', { exact: true }).boundingBox();
  const refresh = await page.getByRole('button', { name: 'Refresh', exact: true }).boundingBox();
  expect(count && refresh && (count.x + count.width <= refresh.x || count.y + count.height <= refresh.y)).toBeTruthy();
});

test('connects an existing model from its role and starts a draft without changing the fast route', async ({ page }) => {
  await boot(page, { custom: true, workspace: true });
  await page.getByRole('button', { name: 'Configure', exact: true }).click();
  const edit = page.getByRole('button', { name: 'Primary Model · Edit Profile' });
  await expect(edit).toBeInViewport();
  await edit.press('Enter');
  const profile = page.getByRole('dialog', { name: 'Edit Model Profile' });
  await profile.getByLabel('API Key', { exact: true }).fill('fixture-primary');
  await profile.getByRole('button', { name: 'Save Profile' }).click();
  await expect(profile).toHaveCount(0);
  expect((await state(page)).saves).toBe(0);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const example = page.getByRole('button', { name: 'Explore the project', exact: true });
  await expect(example).toBeInViewport();
  const saved = await state(page);
  expect(saved.saves).toBe(1);
  expect(saved.settings.modelProfiles[0]).toMatchObject({ apiMode: 'custom', apiKey: 'fixture-primary' });
  expect(saved.settings.modelProfiles[1].apiKey).toBe('fixture-fast');
  const input = page.locator('.chat-input-box textarea');
  await example.press('Enter');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(/Walk me through the entry point/);
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
});

test('mode-specific examples append without replacing a draft, switching mode or submitting', async ({ page }) => {
  await boot(page, { workspace: true });
  const key = page.getByLabel('DeepSeek API Key', { exact: true });
  await key.fill('fixture-primary');
  await key.press('Enter');
  await expect(page.getByRole('button', { name: 'Add a regression test' })).toBeVisible();
  const mode = page.locator('[data-mode-selector]');
  const input = page.locator('.chat-input-box textarea');
  await input.fill('My notes');
  await mode.selectOption('ask');
  await expect(page.getByRole('button', { name: 'Add a regression test' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Trace a feature' }).click();
  await expect(input).toHaveValue(/^My notes\nPick a representative feature/);
  await expect(input).toBeFocused();
  await expect(mode).toHaveValue('ask');
  await expect.poll(() => input.evaluate((el: HTMLTextAreaElement) => el.selectionStart === el.value.length)).toBe(true);
  await mode.selectOption('plan');
  await expect(page.getByRole('button', { name: 'Plan the next iteration' })).toBeVisible();
  await mode.selectOption('app');
  await expect(page.getByRole('button', { name: 'CSV chart viewer' })).toBeVisible();
  await expect(input).toHaveValue(/^My notes\nPick a representative feature/);
});

test('an unconfigured workspace can open the project switcher without entering a key', async ({ page }) => {
  await boot(page, { workspace: true });
  await page.getByRole('button', { name: 'Skip', exact: true }).click();
  await page.getByRole('button', { name: 'Open project', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Close Current Project', exact: true })).toBeVisible();
  expect((await state(page)).saves).toBe(0);
});

test.describe('compact chat in a scaled window', () => {
  test.use({ viewport: { width: 683, height: 384 }, deviceScaleFactor: 2 });

  test('first visit exposes provider choice, skip and save before and after a failed write', async ({ page }) => {
    await boot(page, { retry: true });
    const dialog = page.getByRole('dialog', { name: 'Welcome to CodePapr' });
    const input = dialog.getByLabel('DeepSeek API Key', { exact: true });
    const footer = dialog.locator('footer');
    const save = footer.getByRole('button', { name: 'Save & start' });
    await expect(input).toBeFocused();
    await expect(footer.getByRole('button')).toHaveCount(3);
    for (const button of await footer.getByRole('button').all()) await expect(button).toBeInViewport({ ratio: 0.99 });
    await input.fill('fixture-primary');
    await input.press('Enter');
    await expect(dialog.getByRole('alert')).toBeInViewport({ ratio: 0.99 });
    await expect(input).toBeFocused();
    await expect(save).toBeInViewport({ ratio: 0.99 });
    await save.click();
    await expect(dialog).toHaveCount(0);
    expect((await state(page)).saves).toBe(2);
  });

  test('both setup actions stay in view when the composer grows', async ({ page }) => {
    await boot(page, { workspace: true });
    await page.getByRole('button', { name: 'Skip', exact: true }).click();
    const chat = page.locator('[data-chat-scroll]');
    await expect(chat.getByRole('button')).toHaveCount(2);
    // A larger composer or header leaves just 116 logical pixels.
    await chat.evaluate(el => { el.style.maxHeight = '116px'; });
    for (const button of await chat.getByRole('button').all()) await expect(button).toBeInViewport({ ratio: 0.99 });
    await chat.getByRole('button', { name: 'Configure', exact: true }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
  });

  test('example and project actions fit above the composer', async ({ page }) => {
    await boot(page, { workspace: true });
    const key = page.getByLabel('DeepSeek API Key', { exact: true });
    await key.fill('fixture-primary');
    await key.press('Enter');
    const chat = page.locator('[data-chat-scroll]');
    await expect(chat.getByRole('button', { name: 'Open project', exact: true })).toBeVisible();
    await expect.poll(() => chat.evaluate(el =>
      el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1
    )).toBe(true);
    const examples = chat.getByRole('button');
    await expect(examples).toHaveCount(4);
    for (const button of await examples.all()) await expect(button).toBeInViewport({ ratio: 0.99 });
  });
});
