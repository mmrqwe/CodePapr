import { test, expect } from './fixtures';
import { openStreamingChat } from './streamingChat';

test('stopping the worker keeps queued files and the draft until explicitly resumed', async ({ page }) => {
  const { input, prompts, finish, queue } = await openStreamingChat(page);
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Attach files or images' }).click();
  await (await chooser).setFiles({ name: 'queued.ts', mimeType: 'text/plain', buffer: Buffer.from('const n = 73;') });
  await expect(page.getByText('queued.ts', { exact: true })).toBeVisible();
  await input.fill('Check this snippet');
  await input.press('Enter');
  await expect(queue).toContainText('Check this snippet');
  await queue.getByRole('button', { name: 'Move back to input' }).click();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('Check this snippet');
  await expect(page.getByText('queued.ts', { exact: true })).toBeVisible();
  await input.fill('Check edited snippet');
  await input.press('Enter');
  await input.fill('Private draft');
  await page.getByRole('button', { name: 'Stop current turn' }).click();
  await expect(queue).toContainText('Queue paused');
  await expect(input).toHaveValue('Private draft');
  await expect.poll(prompts).toHaveLength(1);
  await queue.getByRole('button', { name: 'Resume' }).click();
  await expect(page.getByText('Complete turn 2.', { exact: true })).toBeVisible();
  await finish();
  await expect(queue).toHaveCount(0);
  await expect(input).toHaveValue('Private draft');
  expect(await prompts()).toEqual([
    expect.stringContaining('Start first turn'), expect.stringContaining('Check edited snippet\n\n--- queued.ts ---\nconst n = 73;'),
  ]);
  await expect(page.getByText('Complete turn 1.', { exact: true })).toHaveCount(0);
});

test('queue removal keeps keyboard focus within the remaining list and then returns to the composer', async ({ page }) => {
  const { input, prompts, finish, queue } = await openStreamingChat(page);
  await page.setViewportSize({ width: 683, height: 384 });
  await expect(page.getByRole('combobox', { name: 'Current Mode' })).toBeDisabled();
  for (const text of ['One', 'Two', 'Three']) {
    await input.fill(text);
    await input.press('Enter');
  }
  const remove = queue.getByRole('button', { name: 'Remove from queue' });
  await expect(remove.nth(1)).toHaveAccessibleDescription('Two');
  await remove.nth(1).press('Enter');
  await expect(remove.nth(1)).toBeFocused();
  await expect(remove.nth(1)).toHaveAccessibleDescription('Three');
  await remove.nth(1).press('Enter');
  await expect(remove.first()).toBeFocused();
  await expect(remove.first()).toHaveAccessibleDescription('One');
  await remove.first().press('Enter');
  await expect(input).toBeFocused();
  await expect(input).toBeInViewport({ ratio: 0.95 });
  await finish();
  await expect(page.getByText('Complete turn 1.', { exact: true })).toBeVisible();
  expect(await prompts()).toHaveLength(1);
});

test('a full queue leaves the composer accessible and respects a manual pause', async ({ page }) => {
  const { input, prompts, finish, queue } = await openStreamingChat(page);
  for (let index = 1; index <= 20; ++index) {
    await input.fill('Queued task ' + index);
    await input.press('Enter');
  }
  await expect(queue.getByRole('listitem')).toHaveCount(20);
  await expect(input).toBeInViewport({ ratio: 1 });
  await expect(page.locator('[data-chat-scroll]')).toBeInViewport();
  const list = queue.getByRole('list');
  expect(await list.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  await input.fill('Still here');
  await input.press('Enter');
  await expect(input).toHaveValue('Still here');
  await queue.getByRole('button', { name: 'Pause', exact: true }).click();
  await finish();
  await expect(page.getByText('Complete turn 1.', { exact: true })).toBeVisible();
  expect(await prompts()).toHaveLength(1);
  await queue.getByRole('button', { name: 'Clear queue' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Clear queue' }).click();
  await expect(input).toBeFocused();
  await expect(queue).toHaveCount(0);
  await expect(input).toHaveValue('Still here');
});

test('automatic delivery runs outstanding follow-ups in order once per turn', async ({ page }) => {
  const { input, prompts, finish, queue } = await openStreamingChat(page);
  for (const text of ['Follow-up one', 'Follow-up two']) {
    await input.fill(text);
    await input.press('Enter');
  }
  await expect(queue.getByRole('listitem')).toHaveCount(2);
  await finish();
  await expect(page.getByText('Complete turn 3.', { exact: true })).toBeVisible();
  await expect(queue).toHaveCount(0);
  expect(await prompts()).toEqual([
    expect.stringContaining('Start first turn'),
    expect.stringContaining('Follow-up one'),
    expect.stringContaining('Follow-up two'),
  ]);
  await expect(page.getByRole('button', { name: 'Stop current turn' })).toHaveCount(0);
});

test('bulk removal holds the queued work until the user cancels or confirms', async ({ page }) => {
  const { input, prompts, queue, finish } = await openStreamingChat(page);
  for (const text of ['First', 'Second']) {
    await input.fill(text);
    await input.press('Enter');
  }
  await input.fill('Still drafting');
  const clear = queue.getByRole('button', { name: 'Clear queue' });
  const dialog = page.getByRole('dialog', { name: 'Clear queue' });
  await clear.click();
  await expect(dialog).toBeVisible();
  await dialog.press('Escape');
  await expect(clear).toBeFocused();
  await expect(queue.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  await clear.click();
  await finish();
  await expect(page.getByText('Complete turn 1.', { exact: true })).toBeVisible();
  await expect(queue.getByRole('listitem')).toHaveCount(2);
  await dialog.press('Escape');
  await expect(queue.getByRole('button', { name: 'Resume', exact: true })).toBeVisible();
  await clear.click();
  await dialog.getByRole('button', { name: 'Clear queue', exact: true }).click();
  await expect(queue).toHaveCount(0);
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('Still drafting');
  expect(await prompts()).toHaveLength(1);
});

test('text files from Windows editors keep their encoding through queue, edit and send', async ({ page }) => {
  const { input, prompts, queue, finish } = await openStreamingChat(page);
  const choose = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Attach files or images' }).click();
  await (await choose).setFiles([
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('\ufeff任务：检查附件🧪', 'utf16le') },
    { name: 'legacy.txt', mimeType: 'text/plain', buffer: Buffer.from('d6d0cec4b2e2cad4', 'hex') },
    { name: 'modern.txt', mimeType: 'text/plain', buffer: Buffer.from('输入正常') },
    { name: 'types.ts', mimeType: 'video/mp2t', buffer: Buffer.from('export const status = 31;') },
  ]);
  await expect(page.getByText('notes.txt', { exact: true })).toBeVisible();
  await expect(page.getByText('legacy.txt', { exact: true })).toBeVisible();
  await input.fill('Compare files');
  await input.press('Enter');
  await expect(queue.getByRole('listitem')).toHaveCount(1);
  await queue.locator('[data-edit-queued]').click();
  await expect(page.getByText('legacy.txt', { exact: true })).toBeVisible();
  await input.fill('Check encodings');
  await input.press('Enter');
  await finish();
  await expect(page.getByText('Complete turn 2.', { exact: true })).toBeVisible();
  const next = (await prompts())[1];
  for (const line of ['Check encodings', '任务：检查附件🧪', '中文测试', '输入正常', 'export const status = 31;']) {
    expect(next).toContain(line);
  }
  expect(next).not.toContain('\ufffd');
});
