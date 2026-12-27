import { test, expect } from './fixtures';
import { openReview as boot } from './reviewFixture';

const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jAFsAAAAASUVORK5CYII=';

test('startup waits for the saved project before accepting a new session or draft', async ({ page }) => {
  await boot(page, true);
  await expect(page.getByRole('button', { name: /New Session/ })).toBeEnabled();
  await page.locator('textarea').last().fill('first draft after reopening');
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
});

for (const mode of ['defer', 'fail'] as const) {
  test(`reset can reach saved files after a ${mode === 'fail' ? 'failed' : 'slow'} history read`, async ({ page }) => {
    await boot(page, false, mode);
    const row = page.locator('[data-window-item][data-message-id="user"]');
    const reset = row.getByRole('button', { name: 'Reset to here' });
    if (mode === 'defer') {
      await expect(page.locator('body')).toHaveAttribute('data-checkpoints-pending', 'true');
      await expect(reset).toBeDisabled();
      await page.evaluate(() => { window.dispatchEvent(new Event('open-checkpoints')); });
    } else {
      const alert = page.getByRole('status').filter({ hasText: 'History temporarily unavailable' });
      await alert.getByRole('button', { name: 'Retry file history' }).click();
      await expect(alert).toHaveCount(0);
    }
    await expect(reset).toBeEnabled();
    await row.getByText('Review this file').hover();
    await reset.click();
    await expect(page.getByRole('dialog', { name: 'Reset files and conversation' })).toContainText('Files to restore: 1');
  });
}

test('previews deletions, returns focus to the message and recovers the newer draft separately', async ({ page }) => {
  await boot(page);
  const errors: string[] = [];
  page.on('console', (event) => { if (event.type() === 'error') errors.push(event.text()); });
  const composer = page.locator('textarea').last();
  await composer.fill('Please check my next draft');
  await page.locator('input[type="file"][accept*="image/"][accept*=".ts"]').setInputFiles({
    name: 'new.txt', mimeType: 'text/plain', buffer: Buffer.from('new context'),
  });
  await expect(page.getByText('new.txt', { exact: true })).toBeVisible();
  const row = page.locator('[data-window-item][data-message-id="user"]');
  const action = row.getByRole('button', { name: 'Reset to here' });
  await row.getByText('Review this file').hover();
  await expect(action.locator('..')).toHaveCSS('opacity', '1');
  await action.click();
  const dialog = page.getByRole('dialog', { name: 'Reset files and conversation' });
  await expect(dialog).toContainText('Reattach');
  await expect(dialog).toContainText('Files to restore: 1');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(action).toBeFocused();
  await page.mouse.move(1, 1);
  await expect(action.locator('..')).toHaveCSS('opacity', '1');
  await page.keyboard.press('Enter');
  await dialog.getByRole('button', { name: 'Show details' }).click();
  await expect(dialog).toContainText('new/中文.txt');
  await expect(dialog).toContainText('gone.ts');
  await dialog.getByRole('button', { name: 'Reset', exact: true }).click();
  await expect(composer).toHaveValue('Review this file');
  await expect(row).toHaveCount(0);
  await expect(page.getByText('new.txt', { exact: true })).toHaveCount(0);
  await page.locator('[data-restore-draft]').click();
  await expect(composer).toHaveValue('Please check my next draft');
  await expect(page.getByText('new.txt', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Undo reset', exact: true }).click();
  const undo = page.getByRole('dialog', { name: 'Undo reset' });
  await expect(undo).toContainText('File review');
  await undo.getByRole('button', { name: 'Confirm undo' }).click();
  await expect(row).toBeInViewport();
  await expect(composer).toHaveValue('Please check my next draft');
  await expect(page.getByText('new.txt', { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('a pending file read blocks send and reset while keeping the image preview keyboard accessible', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = async function () {
      if (this.name === 'slow.txt' || this.name === 'cancel.txt') {
        await new Promise<void>((resolve) => window.addEventListener('release-read', () => resolve(), { once: true }));
      }
      return read.call(this);
    };
  });
  const composer = page.locator('textarea').last();
  await composer.fill('Do not send yet');
  const files = page.locator('input[type="file"][accept*="image/"][accept*=".ts"]');
  await files.setInputFiles({ name: 'image.png', mimeType: 'image/png', buffer: Buffer.from(image, 'base64') });
  const preview = page.getByRole('button', { name: 'Image × 1', exact: true });
  await preview.click();
  await expect(page.getByRole('dialog', { name: 'Image preview' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(preview).toBeFocused();
  await files.setInputFiles({ name: 'cancel.txt', mimeType: 'text/plain', buffer: Buffer.from('late') });
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
  await page.locator('[data-cancel-attachments]').click();
  await expect(composer).toHaveValue('Do not send yet');
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Reset to here' })).toBeEnabled();
  await files.setInputFiles({ name: 'slow.txt', mimeType: 'text/plain', buffer: Buffer.from('file text') });
  await expect(page.getByText('Reading attachments…')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Reset to here' })).toBeDisabled();
  await composer.press('Enter');
  await page.evaluate(() => { window.dispatchEvent(new Event('release-read')); });
  await expect(page.getByText('slow.txt', { exact: true })).toBeVisible();
  await expect(page.getByText('cancel.txt', { exact: true })).toHaveCount(0);
  await expect(preview).toBeVisible();
  await expect(composer).toHaveValue('Do not send yet');
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
});

test('editing a slash command keeps IME and Shift+Enter separate from send', async ({ page }) => {
  await boot(page);
  const input = page.locator('textarea').last();
  const menu = page.getByRole('listbox', { name: 'Commands' });
  await input.fill('/help');
  await expect(menu).toBeVisible();
  await input.press('Shift+Enter');
  await expect(input).toHaveValue('/help\n');
  await expect(menu).toHaveCount(0);
  await input.fill('/he');
  await expect(menu).toBeVisible();
  const option = menu.getByRole('option', { selected: true });
  await expect(option).toContainText('/help');
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await expect(input).toHaveValue('/he');
  await option.click();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('/help ');
  await input.fill('/');
  await expect(menu).toBeVisible();
  const before = await input.getAttribute('aria-activedescendant');
  await input.press('ArrowDown');
  await expect(input).not.toHaveAttribute('aria-activedescendant', before!);
  await input.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(input).toHaveValue('/');
  await input.fill('/he');
  await input.press('Tab');
  await expect(input).toHaveValue('/help ');
  await expect(input).toBeFocused();
});

test('an interrupted restore survives reload and never replays the conversation', async ({ page }) => {
  await boot(page);
  const sha = 'd'.repeat(40);
  await page.evaluate((backupSha) => {
    const mock = window.__CODEPAPR_E2E__;
    mock.setHandler('restore_execute', () => ({
      ok: false, backupRef: 'refs/backup', backupSha, filesRestored: 0, filesDeleted: 0,
      error: 'SNAPSHOT_RESTORE_PARTIAL: ' + backupSha + ': edited.ts is locked',
    }));
  }, sha);
  await page.getByText('Review this file', { exact: true }).hover();
  await page.getByRole('button', { name: 'Reset to here' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Reset', exact: true }).click();
  await expect(page.getByText(/edited.ts is locked/)).toBeVisible();
  await expect(page.getByText('Review completed.', { exact: true })).toBeVisible();
  const backup = page.getByRole('button', { name: 'Review backup' });
  await expect(backup).toBeVisible();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('test-restore-history'))).toContain(sha);
  await page.reload();
  await expect(backup).toBeVisible();
  await page.evaluate((sha) => {
    const mock = window.__CODEPAPR_E2E__;
    mock.setHandler('restore_undo', (args: { expectedBackupSha: string; expectedWorkspaceState: string }) => {
      if (args.expectedBackupSha !== sha || args.expectedWorkspaceState !== sha + '-preview') throw Error('wrong preview');
      document.body.dataset.backupUsed = sha;
    });
  }, sha);
  await backup.click();
  const dialog = page.getByRole('dialog', { name: 'Recover files from backup' });
  await expect(dialog).toBeFocused();
  await dialog.getByRole('button', { name: 'Show details' }).click();
  await expect(dialog).toContainText('edited.ts');
  await page.keyboard.press('Escape');
  await expect(backup).toBeFocused();
  await expect(page.locator('body')).not.toHaveAttribute('data-backup-used');
  await page.keyboard.press('Enter');
  await dialog.getByRole('button', { name: 'Restore backup', exact: true }).click();
  await expect(page.locator('body')).toHaveAttribute('data-backup-used', sha);
  await expect(backup).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('test-restore-history'))).toBe('[]');
  await expect(page.getByText('Review completed.', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText('Review completed.', { exact: true })).toBeVisible();
  await expect(backup).toHaveCount(0);
});
