import { test, expect, configureVoiceTest } from './fixtures';
import { tauriMockInitScript } from './tauriMock';

test('an avatar decode only updates the draft and selection that requested it', async ({ page }) => {
  await page.addInitScript(`${tauriMockInitScript}
    (() => {
      const mock = window.__CODEPAPR_E2E__;
      mock.setHandler('load_app_settings', () => ({
        settingsJson: JSON.stringify({
          lang: 'en', experimentalCharacters: true, apiMode: 'local', model: 'avatar-qa',
        }),
      }));
      mock.setHandler('load_app_characters', () => ({
        charactersJson: JSON.stringify({
          version: 1,
          characters: [{ id: 'avatar-a', name: 'Alpha fixture' }, { id: 'avatar-b', name: 'Beta fixture' }],
        }),
        revision: 1, dbPath: '',
      }));
      const decode = window.createImageBitmap.bind(window);
      window.createImageBitmap = (source, ...args) => {
        if (!(source instanceof File) || !source.name.startsWith('delayed-')) return decode(source, ...args);
        return new Promise((resolve, reject) => {
          mock.setHandler('finish_' + source.name, () => decode(source, ...args).then(resolve, reject));
        });
      };
    })();
  `);

  await page.goto('/');
  await page.getByRole('button', { name: 'Characters', exact: true }).click();
  const alpha = page.getByRole('button', { name: /Alpha fixture/ });
  const beta = page.getByRole('button', { name: /Beta fixture/ });
  const betaAvatar = page.getByRole('img', { name: 'Beta fixture', exact: true });
  const input = page.locator('input[type=file][accept="image/*"]');
  const image = async (name: string, color: string) => {
    const dataUrl = await page.evaluate((fill) => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = fill;
      ctx.fillRect(0, 0, 1, 1);
      return canvas.toDataURL();
    }, color);
    return { name, mimeType: 'image/png', buffer: Buffer.from(dataUrl.split(',')[1], 'base64') };
  };
  const waitForDecode = (name: string) => page.waitForFunction((fileName) => {
    return window.__CODEPAPR_E2E__.listHandlers().includes('finish_' + fileName);
  }, name);
  const finishDecode = async (name: string) => {
    await page.evaluate(async (fileName) => {
      await window.__TAURI_INTERNALS__.invoke('finish_' + fileName);
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }, name);
  };

  await alpha.click();
  await input.setInputFiles(await image('delayed-alpha.png', 'red'));
  await waitForDecode('delayed-alpha.png');
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await beta.click();
  await finishDecode('delayed-alpha.png');
  await expect(betaAvatar).toHaveCount(0);

  await input.setInputFiles(await image('delayed-beta.png', 'blue'));
  await waitForDecode('delayed-beta.png');
  await input.setInputFiles(await image('new-beta.png', 'green'));
  await expect(betaAvatar).toBeVisible();
  const latestAvatar = await betaAvatar.getAttribute('src');
  await finishDecode('delayed-beta.png');
  await expect(betaAvatar).toHaveAttribute('src', latestAvatar!);

  await input.setInputFiles(await image('delayed-after-removal.png', 'purple'));
  await waitForDecode('delayed-after-removal.png');
  await page.getByRole('button', { name: 'Remove Avatar' }).click();
  await finishDecode('delayed-after-removal.png');
  await expect(betaAvatar).toHaveCount(0);
});

test('character export retries a stored avatar when its initial preview failed', async ({ page }) => {
  await page.addInitScript(`${tauriMockInitScript}
    (() => {
      const mock = window.__CODEPAPR_E2E__;
      const avatarPath = 'saved-avatar.png';
      const image = 'data:image/png;base64,iVBORw0KGgo=';
      let previewReady = false;
      mock.setHandler('load_app_settings', () => ({
        settingsJson: JSON.stringify({
          lang: 'en', experimentalCharacters: true, apiMode: 'local', model: 'avatar-qa',
        }),
      }));
      mock.setHandler('load_app_characters', () => ({
        charactersJson: JSON.stringify({ characters: [{ id: 'avatar-export', name: 'Export sample', avatarPath }] }),
        revision: 1, dbPath: '',
      }));
      mock.setHandler('read_character_avatar', ({ filePath }) => {
        if (!previewReady || filePath !== avatarPath) throw new Error('Avatar currently unavailable');
        return image;
      });
      mock.setHandler('enable_avatar_preview', () => { previewReady = true; });
      mock.setHandler('plugin:dialog|save', () => 'export.png');
      mock.setHandler('export_character_card', ({ avatarDataUrl }) => {
        if (avatarDataUrl !== image) throw new Error('Export dropped the saved avatar');
      });
    })();
  `);
  await page.goto('/');
  await page.getByRole('button', { name: 'Characters', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Remove Avatar' })).toBeVisible();
  await expect(page.getByRole('img', { name: 'Export sample' })).toHaveCount(0);
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('enable_avatar_preview'));
  await page.getByRole('button', { name: 'Export PNG' }).click();
  await expect(page.getByText('Character card exported')).toBeVisible();
});

test('voice cleanup refreshes a stale preview before removing files', async ({ page }) => {
  await configureVoiceTest(page);
  await page.goto('/');
  await page.evaluate(() => {
    const mock = window.__CODEPAPR_E2E__;
    let revision = 41;
    let orphanBytes = 2048;
    let resume!: () => void;
    const holdRefresh = new Promise<void>(resolve => { resume = resolve; });
    mock.setHandler('resume_voice_preview', () => resume());
    mock.setHandler('tts_voice_storage_summary', async ({ protectedCharacterIds }: { protectedCharacterIds: string[] }) => {
      if (protectedCharacterIds.join() !== 'voice-qa') throw new Error('Missing draft protection');
      if (orphanBytes === 1024) await holdRefresh;
      return { totalBytes: 4096, orphanBytes, revision, storageState: 'scan-' + orphanBytes };
    });
    mock.setHandler('tts_prune_voice_storage', ({ expectedRevision, expectedStorageState, protectedCharacterIds }: {
      expectedRevision: number;
      expectedStorageState: string;
      protectedCharacterIds: string[];
    }) => {
      if (protectedCharacterIds.join() !== 'voice-qa') throw new Error('Missing draft protection');
      if (expectedRevision !== revision) throw new Error('character-library-conflict');
      if (expectedStorageState !== 'scan-' + orphanBytes) throw new Error('Missing storage check');
      const freedBytes = orphanBytes;
      orphanBytes = 0;
      return { deletedFiles: 1, freedBytes, failedEntries: 0 };
    });
    mock.setHandler('advance_voice_revision', () => {
      revision += 1;
      orphanBytes = 1024;
    });
  });
  await page.getByRole('button', { name: 'Characters', exact: true }).click();
  await page.getByRole('button', { name: 'Voice', exact: true }).click();
  const clean = page.getByRole('button', { name: 'Clean orphan files' });
  await expect(clean).toBeVisible();
  const dialog = page.getByRole('dialog', { name: 'Clean orphan files' });
  const remove = dialog.getByRole('button', { name: 'Delete files' });
  await clean.click();
  await expect(dialog).toBeFocused();
  await expect(dialog).toContainText('2 KB');
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  await expect(clean).toBeFocused();
  await expect(page.getByText(/account for 2 KB/)).toBeVisible();

  await clean.press('Enter');
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('advance_voice_revision'));
  await remove.click();
  await expect(page.getByText(/The character library or voice files changed.*Nothing was deleted/)).toBeVisible();
  await expect(page.getByRole('group', { name: 'Voice storage' })).toBeFocused();
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('resume_voice_preview'));
  await expect(page.getByText(/account for 1 KB/)).toBeVisible();
  await expect(clean).toBeFocused();

  await clean.press('Enter');
  await expect(dialog).toContainText('1 KB');
  await remove.press('Enter');
  await expect(page.getByText('Removed 1 item and freed 1 KB.')).toBeVisible();
  await expect(page.getByText(/no orphaned files to clean/)).toBeVisible();
  await expect(clean).toHaveCount(0);
  await expect(page.getByRole('group', { name: 'Voice storage' })).toBeFocused();
});
