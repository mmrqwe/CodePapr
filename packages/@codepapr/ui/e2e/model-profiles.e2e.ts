import { expect, test } from './fixtures';
import { bootFirstProfile } from './firstProfile';

test.use({ viewport: { width: 1000, height: 680 } });

test.describe('compact model editor', () => {
  test.use({ viewport: { width: 683, height: 384 }, deviceScaleFactor: 2 });

  test('model setup keeps each keyboard control and both footer actions in view', async ({ page }) => {
    await bootFirstProfile(page);
    await page.getByRole('button', { name: /OpenAI/ }).click();
    await page.getByRole('button', { name: /Add Model Profile/ }).press('Enter');
    const dialog = page.getByRole('dialog', { name: 'New Model Profile' });
    const preset = dialog.getByLabel('Quick Template Preset');
    await preset.selectOption({ label: 'OpenAI (GPT-6.3 Astra · Responses)' });
    await expect(dialog.getByLabel('Profile Name')).toHaveValue('OpenAI GPT-6.3 Astra');
    const save = dialog.getByRole('button', { name: 'Save Profile' });
    await expect(save).toBeInViewport({ ratio: 0.99 });
    await expect(dialog.getByRole('button', { name: /^Test Connection/ })).toBeInViewport({ ratio: 0.99 });
    const key = dialog.getByLabel('API Key', { exact: true });
    await key.fill('fixture-only');
    await expect(key).toBeInViewport({ ratio: 0.99, timeout: 1000 });
    await key.fill('');
    await preset.focus();
    for (let index = 0; index < 10; index++) {
      await page.keyboard.press('Tab');
      const focused = dialog.locator(':focus');
      await expect(focused).toBeInViewport({ ratio: 0.99, timeout: 1000 });
      if (await focused.getAttribute('aria-label') === 'API Key') await page.keyboard.type('fixture-only');
    }
    await expect(dialog.getByLabel('API Key', { exact: true })).toHaveValue('fixture-only');
    await expect(save).toBeInViewport({ ratio: 0.99 });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    expect(await page.evaluate(() => sessionStorage.getItem('saved-settings'))).toBeNull();
  });
});

test('the GPT-6.3 template survives a restart and routes the first turn through Responses', async ({ page }) => {
  await bootFirstProfile(page);
  await page.getByRole('button', { name: /OpenAI/ }).click();
  await page.getByRole('button', { name: 'Primary Model · Edit Profile' }).click();
  const profile = page.getByRole('dialog', { name: 'Edit Model Profile' });
  await profile.getByLabel('Quick Template Preset').selectOption({ label: 'OpenAI (GPT-6.3 Astra · Responses)' });
  await expect(profile.getByLabel('Profile Name')).toHaveValue('OpenAI GPT-6.3 Astra');
  await expect(profile.getByLabel('Model Name', { exact: true })).toHaveValue('gpt-6.3-astra');
  await expect(profile.getByLabel('API Key', { exact: true })).toBeInViewport({ ratio: 0.99 });
  await expect(profile.getByLabel('Model Name', { exact: true })).toBeInViewport({ ratio: 0.99 });
  await expect(profile.getByRole('button', { name: 'Save Profile' })).toBeInViewport({ ratio: 0.99 });
  await expect(profile.getByRole('slider', { name: 'Temperature' })).toBeDisabled();
  await profile.getByLabel('API Key', { exact: true }).fill('fixture-openai');
  await profile.getByRole('button', { name: 'Save Profile' }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const saved = await page.evaluate(() => JSON.parse(sessionStorage.getItem('saved-settings')!));
  expect(saved).toMatchObject({ model: 'gpt-6.3-astra', apiFormat: 'response', apiMode: 'custom' });
  expect(saved.modelProfiles.find((p: { id: string }) => p.id === saved.primaryProfileId)).toMatchObject({
    model: 'gpt-6.3-astra', apiFormat: 'response', multimodalEnabled: true, thinkingEffort: 'medium',
  });
  await page.reload();
  await page.getByRole('button', { name: /New Session/ }).click();
  const input = page.locator('.chat-input-box textarea');
  await input.fill('Run the routing check');
  await input.press('Enter');
  const requests = () => page.evaluate(() => window.__TAURI_INTERNALS__.invoke<{
    url: string; auth: boolean; body: Record<string, unknown>;
  }[]>('fixture-requests'));
  await expect.poll(requests).toHaveLength(1);
  const [request] = await requests();
  expect(request).toMatchObject({
    url: 'https://api.openai.com/v1/responses', auth: true,
    body: { model: 'gpt-6.3-astra', stream: true, reasoning: { effort: 'medium' } },
  });
  expect(request.body).not.toHaveProperty('temperature');
  expect(request.body).not.toHaveProperty('top_p');
  expect(JSON.stringify(request.body.input)).toContain('Run the routing check');
  await expect(page.getByText('Fixture route confirmed.', { exact: true })).toBeVisible();
});

test('upgrading a three-role setup keeps connection checks on their own addresses after an edit and restart', async ({ page }) => {
  await bootFirstProfile(page, {
    apiMode: 'custom', apiFormat: 'openai', baseURL: 'https://main.invalid/v1',
    apiKey: 'fixture-main', model: 'main', extraHeaders: { 'X-Team': 'one' },
    fastApiMode: 'custom', fastApiFormat: 'openai', fastBaseURL: 'https://quick.invalid/v1',
    fastModelEnabled: true, fastModel: 'quick', fastApiKey: 'fixture-quick',
    mentorApiMode: 'custom', mentorApiFormat: 'openai', mentorBaseURL: 'https://review.invalid/v1',
    mentorEnabled: true, mentorModel: 'review', mentorApiKey: 'fixture-review', mentorExtraHeaders: { 'X-Team': 'three' },
  });
  const open = async () => {
    await page.getByRole('button', { name: 'Settings', exact: true }).first().click();
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
    await settings.getByRole('button', { name: 'LLM', exact: true }).click();
    return settings;
  };
  const modal = await open();
  await modal.getByRole('button', { name: 'Primary Model · Edit Profile' }).click();
  const profile = page.getByRole('dialog', { name: 'Edit Model Profile' });
  await profile.getByLabel('Profile Name').fill('Renamed main');
  await profile.getByRole('button', { name: 'Save Profile' }).click();
  await modal.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(modal).toHaveCount(0);
  await page.reload();
  await open();
  await expect(modal.getByRole('button', { name: /^Edit Profile · Renamed main/ })).toBeVisible();
  for (const role of ['Primary', 'Fast', 'Mentor']) {
    await modal.getByRole('button', { name: 'Test Connection · ' + role + ' Model', exact: true }).click();
  }
  await expect(modal.getByRole('status').filter({ hasText: 'Connection OK' })).toHaveCount(3);
  const requests = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('fixture-requests'));
  expect(requests).toEqual(['main', 'quick', 'review'].map((model, i) => ({
    url: 'https://' + model + '.invalid/v1/chat/completions', auth: true, team: ['one', null, 'three'][i],
    body: expect.objectContaining({ model }),
  })));
});

test('a conflicting legacy address stays offline until the user selects the retained profile', async ({ page }) => {
  await bootFirstProfile(page, {
    apiMode: 'deepseek', baseURL: 'https://main.invalid/v1', apiKey: 'fixture-main', model: 'main',
    extraHeaders: { 'X-Team': 'legacy' }, fastModelEnabled: true,
  });
  const requests = () => page.evaluate(() => window.__TAURI_INTERNALS__.invoke('fixture-requests'));
  const note = page.getByRole('status').filter({ hasText: 'Legacy address (review)' });
  await expect(note).toBeVisible();
  await expect(note).not.toContainText('fixture-main');
  expect(await requests()).toEqual([]);
  await page.getByRole('button', { name: 'Open full settings' }).click();
  const choice = page.getByRole('combobox', { name: 'Primary Model', exact: true });
  await expect(choice).toHaveValue('profile-deepseek');
  await choice.selectOption('profile-legacy-review');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const saved = await page.evaluate(() => JSON.parse(sessionStorage.getItem('saved-settings')!));
  expect(saved).toMatchObject({ apiMode: 'custom', baseURL: 'https://main.invalid/v1', fastModelEnabled: false });
  await page.reload();
  await expect(note).toHaveCount(0);
  await page.getByRole('button', { name: 'Settings', exact: true }).first().click();
  await page.getByRole('button', { name: 'LLM', exact: true }).click();
  await expect(choice).toHaveValue('profile-legacy-review');
  expect(await requests()).toEqual([]);
  await page.getByRole('button', { name: 'Test Connection · Primary Model', exact: true }).click();
  await expect.poll(requests).toEqual([{
    url: 'https://main.invalid/v1/chat/completions', auth: true, team: 'legacy', body: expect.objectContaining({ model: 'main' }),
  }]);
});
