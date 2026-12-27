import { expect, test } from './fixtures';
import { bootStreamingChat } from './streamingChat';

test('the first turn after switching folders uses the new rules and @agent, even when history arrives first', async ({ page }) => {
  await page.route('https://**/*', route => route.abort());
  await bootStreamingChat(page);
  const opener = page.getByRole('button', { name: 'Switch or manage recent workspace projects.' });
  await expect(opener).toHaveText('chat');
  await page.evaluate(() => {
    const mock = window.__CODEPAPR_E2E__;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    mock.setHandler('fixture-release-rules', () => release());
    mock.setHandler('plugin:dialog|open', () => '/fixture/slow');
    mock.setHandler('list_workspace_files', ({ relativePath }) => ({
      root: '', truncated: false,
      entries: relativePath === '.CodePapr/agents' ? [{ path: '.CodePapr/agents/fixture-reviewer.md', kind: 'file' }] : [],
    }));
    mock.setHandler('read_text_file', async ({ relativePath }) => {
      if (relativePath === '.CodePapr/AGENTS.md') {
        await gate;
        return { path: relativePath, content: 'Include the fixture-only verification summary.' };
      }
      if (relativePath === '.CodePapr/agents/fixture-reviewer.md') {
        return { path: relativePath, content: '---\ndescription: fixture reviewer\n---\nCheck project conventions.' };
      }
      throw new Error('file not found');
    });
  });
  await opener.press('Enter');
  await page.getByRole('button', { name: 'Open other folder' }).press('Enter');
  await expect(opener).toHaveText('slow');
  const draft = page.locator('.chat-input-box textarea');
  await draft.fill('@fixture-reviewer inspect this');
  await draft.press('Enter');
  await expect(page.getByRole('button', { name: 'Stop current turn' })).toBeVisible();
  const invoke = (cmd: string) => page.evaluate(name => window.__TAURI_INTERNALS__.invoke(name), cmd);
  expect(await invoke('fixture-prompts')).toEqual([]);
  await invoke('fixture-release-rules');
  await expect.poll(() => invoke('fixture-prompts')).toHaveLength(1);
  expect(JSON.stringify(await invoke('fixture-first-messages'))).toContain('fixture-only verification summary');
  expect(await invoke('fixture-prompts')).toEqual([expect.stringContaining('"fixture-reviewer" subagent')]);
  await invoke('fixture-release');
  await expect(page.getByText('Complete turn 1.', { exact: true })).toBeVisible();
});

test('sending without a project keeps pending draft imports separate from the default project’s old chat', async ({ page }) => {
  await page.route('https://**/*', route => route.abort());
  await bootStreamingChat(page);
  const opener = page.getByRole('button', { name: 'Switch or manage recent workspace projects.' });
  await expect(opener).toHaveText('chat');
  await opener.press('Enter');
  await page.getByRole('button', { name: 'Close Current Project' }).press('Enter');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await page.evaluate(() => {
    const mock = window.__CODEPAPR_E2E__;
    const old = { id: 'old', name: 'Previous task', provider: 'openai', model: 'fixture', createdAt: 1, updatedAt: 2 };
    let finishHistory: (() => void) | undefined;
    mock.setHandler('ensure_default_project', () => ({ path: '/fixture/default' }));
    mock.setHandler('load_sessions', async () => {
      await new Promise<void>(resolve => { finishHistory = resolve; });
      return { sessionsJson: JSON.stringify([old]) };
    });
    mock.setHandler('load_all_project_meta', () => ({ metaJson: JSON.stringify({ active_session_id: JSON.stringify('old') }) }));
    mock.setHandler('load_session_messages', () => ({
      messagesJson: JSON.stringify([{ id: 'previous', role: 'user', content: 'other task context', timestamp: 1 }]),
      revision: 'a'.repeat(64),
    }));
    mock.setHandler('aggregate_session_runtime', () => ({ runtimeJson: '{}' }));
    mock.setHandler('fixture-history', () => Boolean(finishHistory));
    mock.setHandler('fixture-activate', () => finishHistory?.());
    const original = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function () {
      if (this.name !== 'pending.txt') return original.call(this);
      return new Promise(resolve => {
        mock.setHandler('fixture-file', () => resolve(new TextEncoder().encode('attachment text').buffer));
      });
    };
  });
  const draft = page.locator('.chat-input-box textarea');
  await draft.fill('fresh task');
  await draft.press('Enter');
  const invoke = (cmd: string) => page.evaluate(name => window.__TAURI_INTERNALS__.invoke(name), cmd);
  await expect.poll(() => invoke('fixture-history')).toBe(true);
  await draft.fill('next draft');
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Attach files or images' }).click();
  await (await chooser).setFiles({ name: 'pending.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture') });
  await expect(page.getByText('Reading attachments…')).toBeVisible();
  await invoke('fixture-activate');
  await expect(opener).toHaveText('default');
  await expect(draft).toHaveValue('next draft');
  await expect(page.getByText('Reading attachments…')).toBeVisible();
  await invoke('fixture-file');
  await expect(page.getByText('pending.txt', { exact: true })).toBeVisible();
  await invoke('fixture-release');
  await expect(page.getByText('Complete turn 1.', { exact: true })).toBeVisible();
  const context = JSON.stringify(await invoke('fixture-first-messages'));
  expect(context).toContain('fresh task');
  expect(context).not.toMatch(/other task context|next draft|attachment text/);
  await page.getByRole('button', { name: 'Previous task', exact: true }).press('Enter');
  await expect(page.getByText('other task context', { exact: true })).toBeVisible();
  await expect(draft).toHaveValue('');
  await expect(page.getByText('pending.txt', { exact: true })).toHaveCount(0);
});
