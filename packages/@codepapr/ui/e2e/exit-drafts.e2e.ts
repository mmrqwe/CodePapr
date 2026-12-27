import { expect, test, type Page } from './fixtures';
import { bootStreamingChat, openStreamingChat } from './streamingChat';
import { openReview } from './reviewFixture';
import { tauriMockInitScript } from './tauriMock';

// Drive the same event as quit.rs without actually closing the browser.
test.beforeEach(async ({ page }) => {
  await page.route('https://**/*', route => route.abort());
  await page.addInitScript(tauriMockInitScript + `
    (() => {
      const mock = window.__CODEPAPR_E2E__;
      let flush, receipt;
      mock.setHandler('load_archived_sessions', () => ({ sessionsJson: '[]' }));
      mock.setHandler('plugin:event|listen', ({ event, handler }) => {
        if (event === 'codepapr:flush-settings') flush = window['_' + handler];
        return handler;
      });
      mock.setHandler('plugin:event|emit', ({ event, payload }) => {
        if (event === 'codepapr:flush-complete') receipt = payload;
      });
      mock.setHandler('fixture-close', ({ request }) => {
        receipt = null;
        flush({ payload: request });
      });
      mock.setHandler('fixture-receipt', () => receipt);
    })();`);
});

function invoke(page: Page, cmd: string, args?: unknown) {
  return page.evaluate(([name, params]) => window.__TAURI_INTERNALS__.invoke(name, params), [cmd, args] as const);
}

async function checkExit(page: Page, request: number, unsent: boolean) {
  await invoke(page, 'fixture-close', { request });
  await expect.poll(() => invoke(page, 'fixture-receipt')).toEqual({
    request, lang: 'en', ok: !unsent, ...(unsent && { unsent: true }),
  });
}

test('quitting pauses automatic delivery until the user returns and resumes it', async ({ page }) => {
  const { input, queue, prompts, finish } = await openStreamingChat(page);
  await input.fill('Follow up after confirmation');
  await input.press('Enter');
  await expect(queue.getByRole('listitem')).toHaveCount(1);
  await checkExit(page, 0, true); // A status probe must not change the queue.
  await expect(queue.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  await checkExit(page, 1, true);
  await expect(queue.getByRole('button', { name: 'Resume' })).toBeVisible();
  await finish();
  await expect(page.getByText('Complete turn 1.', { exact: true })).toBeVisible();
  expect(await prompts()).toHaveLength(1);
  await queue.getByRole('button', { name: 'Resume' }).click();
  await expect(page.getByText('Complete turn 2.', { exact: true })).toBeVisible();
  expect(await prompts()).toHaveLength(2);
  await checkExit(page, 2, false);
});

test('a submitted first message stays protected while the default project is opening', async ({ page }) => {
  await bootStreamingChat(page);
  const opener = page.getByRole('button', { name: 'Switch or manage recent workspace projects.' });
  await expect(opener).toHaveText('chat');
  await opener.press('Enter');
  await page.getByRole('button', { name: 'Close Current Project' }).press('Enter');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.evaluate(() => {
    const mock = window.__CODEPAPR_E2E__;
    let ready: (() => void) | undefined;
    mock.setHandler('ensure_default_project', () => new Promise(resolve => {
      ready = () => resolve({ path: '/fixture/restored' });
    }));
    mock.setHandler('fixture-opening', () => Boolean(ready));
    mock.setHandler('fixture-open', () => ready?.());
  });
  const draft = page.locator('.chat-input-box textarea');
  await draft.fill('Prepare a first turn');
  await draft.press('Enter');
  await expect.poll(() => invoke(page, 'fixture-opening')).toBe(true);
  await expect(draft).toHaveValue('');
  await checkExit(page, 1, true);
  await invoke(page, 'fixture-open');
  await expect.poll(() => invoke(page, 'fixture-prompts')).toEqual([expect.stringContaining('Prepare a first turn')]);
  await checkExit(page, 2, false);
  await invoke(page, 'fixture-release');
  await expect(page.getByText('Complete turn 1.', { exact: true })).toBeVisible();
});

test('reading a slash command and its template inputs never leaves the draft unprotected', async ({ page }) => {
  await bootStreamingChat(page);
  await page.getByTitle('Create a new task session.', { exact: true }).click();
  await page.evaluate(() => {
    const mock = window.__CODEPAPR_E2E__;
    let next: (() => void) | undefined;
    let stage = '';
    mock.setHandler<{ relativePath: string }>('read_text_file', ({ relativePath }) => {
      const definition = relativePath.endsWith('/fixture-turn.md');
      if (!definition && relativePath !== 'before.txt') throw new Error('file not found');
      stage = definition ? 'definition' : 'expansion';
      const content = definition ? 'Summarize @before.txt for $ARGUMENTS' : 'fixture contents';
      return new Promise(resolve => { next = () => resolve({ content, path: relativePath }); });
    });
    mock.setHandler('fixture-stage', () => stage);
    mock.setHandler('fixture-next', () => next?.());
  });
  const draft = page.locator('.chat-input-box textarea');
  await draft.fill('/fixture-turn the reviewer');
  await draft.press('Enter');
  for (const [index, name] of ['definition', 'expansion'].entries()) {
    await expect.poll(() => invoke(page, 'fixture-stage')).toBe(name);
    await expect(draft).toHaveValue('');
    await checkExit(page, index + 1, true);
    await invoke(page, 'fixture-next');
  }
  await expect.poll(() => invoke(page, 'fixture-prompts')).toEqual([expect.stringContaining('fixture contents')]);
  await invoke(page, 'fixture-release');
  await expect(page.getByText('Complete turn 1.', { exact: true })).toBeVisible();
  await checkExit(page, 3, false);
});

test('quitting protects edited settings until the change is reverted or saved', async ({ page }) => {
  await bootStreamingChat(page);
  await page.getByTitle('Open settings', { exact: true }).first().click();
  const tools = page.getByRole('combobox', { name: 'Agent tools' });
  await expect(tools).toHaveValue('default');
  await checkExit(page, 1, false);
  await tools.selectOption('minimal');
  await checkExit(page, 2, true);
  await tools.selectOption('default');
  await checkExit(page, 3, false);
  await tools.selectOption('minimal');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(tools).toBeHidden();
  await checkExit(page, 4, false);
});

test('quitting protects project rules without writing them and recognizes Monaco undo', async ({ page }) => {
  await bootStreamingChat(page);
  await page.evaluate(() => {
    const mock = window.__CODEPAPR_E2E__;
    let disk = '# Project notes';
    mock.setHandler('read_text_file', () => ({ content: disk }));
    mock.setHandler('write_text_file', ({ content }: { content: string }) => { disk = content; });
    mock.setHandler('fixture-disk', () => disk);
  });
  await page.getByTitle(/^Edit \.CodePapr\/AGENTS\.md/).click();
  const modal = page.getByRole('dialog', { name: 'Project Config' });
  const editor = modal.locator('.monaco-editor').first();
  const input = editor.locator('textarea.inputarea');
  const lines = editor.locator('.view-lines');
  await expect(lines).toContainText('Project notes', { timeout: 12000 });
  await checkExit(page, 1, false);
  await input.press('Control+End');
  await page.keyboard.type(' draft');
  await expect(lines).toContainText('Project notes draft');
  await checkExit(page, 2, true);
  expect(await invoke(page, 'fixture-disk')).toBe('# Project notes');
  await input.press('Control+z');
  await expect(lines).not.toContainText('draft');
  await checkExit(page, 3, false);
  await page.keyboard.type(' final');
  await modal.getByRole('button', { name: 'Save Rules' }).click();
  await expect.poll(() => invoke(page, 'fixture-disk')).toBe('# Project notes final');
  await checkExit(page, 4, false);
});

async function closeDuringRestore(page: Page, request: number) {
  await expect(page.locator('body')).toHaveAttribute('data-restoring', 'true');
  await invoke(page, 'fixture-close', { request });
  const early = await page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const receipt = await window.__TAURI_INTERNALS__.invoke('fixture-receipt');
    window.dispatchEvent(new Event('finish-file-operation'));
    return receipt;
  });
  expect(early).toBeNull();
}

test('quit waits for reset and undo, then checks the resulting draft', async ({ page }) => {
  await openReview(page);
  await page.evaluate(() => {
    const gate = async () => {
      document.body.dataset.restoring = 'true';
      await new Promise(resolve => window.addEventListener('finish-file-operation', resolve, { once: true }));
      delete document.body.dataset.restoring;
    };
    const mock = window.__CODEPAPR_E2E__;
    mock.setHandler('restore_execute', async () => {
      await gate();
      return { ok: true, filesRestored: 3, filesDeleted: 2, backupSha: 'backup', backupRef: 'ref' };
    });
    mock.setHandler('restore_undo', gate);
  });
  const input = page.locator('textarea').last();
  const row = page.locator('[data-window-item][data-message-id="user"]');
  await row.getByText('Review this file').hover();
  await row.getByRole('button', { name: 'Reset to here' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Reset', exact: true }).click();
  await closeDuringRestore(page, 23);
  await expect(input).toHaveValue('Review this file');
  await expect.poll(() => invoke(page, 'fixture-receipt')).toEqual({ request: 23, lang: 'en', ok: false, unsent: true });
  await input.fill('/undo');
  await input.press('Escape');
  await input.press('Enter');
  await page.getByRole('dialog').getByRole('button', { name: 'Confirm undo' }).click();
  await closeDuringRestore(page, 24);
  await expect(row).toBeInViewport();
  await expect(input).toHaveValue('');
  await expect.poll(() => invoke(page, 'fixture-receipt')).toEqual({ request: 24, lang: 'en', ok: true });
});
