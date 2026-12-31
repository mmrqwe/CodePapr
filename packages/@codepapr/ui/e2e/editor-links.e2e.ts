import { expect, test, type Page } from './fixtures';
import { tauriMockInitScript } from './tauriMock';

test.use({ viewport: { width: 1360, height: 840 } });

test.afterEach(async ({ page }) => {
  expect((await page.pageErrors()).map((error) => error.message)).toEqual([]);
});

test.beforeEach(async ({ page }) => {
  await page.addInitScript(`${tauriMockInitScript}
    (() => {
      const mock = window.__CODEPAPR_E2E__;
      const path = '/fixture/editor';
      const prefix = 'value = "' + '🚀'.repeat(180) + 'x'.repeat(80) + 'İ"; ';
      const listed = { path: 'source.py', line: 1, column: [...prefix].length + 1, preview: '…' + prefix.slice(-80) + 'greet()' };
      const history = [
        { id: 'question', role: 'user', timestamp: 1000, content: 'Review the greeting' },
        { id: 'reply', role: 'assistant', timestamp: 2000, content: '[Source link](codepapr-file:source.py)' },
      ];
      const responses = {
        ensure_default_project: { path },
        load_app_settings: { settingsJson: JSON.stringify({ lang: 'en', apiMode: 'local', model: 'fixture' }) },
        load_sessions: { sessionsJson: JSON.stringify([{ id: 'editor', name: 'Editor test', createdAt: 1, updatedAt: 2 }]) },
        load_all_project_meta: { metaJson: JSON.stringify({ active_session_id: 'editor' }) },
        load_session_messages: { messagesJson: JSON.stringify(history), revision: 'a'.repeat(64) },
        load_archived_sessions: { sessionsJson: '[]' }, load_checkpoint_records: [],
        save_message_batch: { revision: 'b'.repeat(64) }, aggregate_session_runtime: { runtimeJson: '{}' },
        snapshot_ensure: { ready: true }, snapshot_list: [],
        snapshot_file_content: 'greet("old")' + '\\n# old'.repeat(1000), snapshot_index_file_content: 'greet("old")',
        list_workspace_files: { entries: [], root: '', truncated: false },
        list_background_processes: [], scan_workspace_apps: [],
        search_workspace_text: { matches: [listed], skippedFiles: 0, truncated: false },
        git_status: { available: true, isRepo: true, branch: 'main', entries: [
          { path: 'source.py', indexStatus: '', worktreeStatus: 'M', isUntracked: false },
        ] },
        git_log: [], git_branch_list: [],
        git_diff: { available: true, stat: 'source.py', diff: '@@ -1 +1 @@\\n-greet("old")\\n+greet()', truncated: false },
        lsp_get_diagnostics: { diagnostics: {} },
        lsp_open_document: { message: { opened: true, diagnostics: [], server: {
          languageId: 'python', serverFamily: 'python', running: true, command: 'fixture',
          openDocuments: 1, stderrTail: [], pid: 1,
        } } },
      };
      for (const [key, value] of Object.entries(responses)) mock.setHandler(key, () => value);
      mock.setHandler('fixture_many_files', () => {
        responses.list_workspace_files.entries = Array.from({ length: 10000 }, (_, i) => {
          const path = 'entry' + i + '.dat';
          return { path, name: path, bytes: 10, isDir: false };
        });
        listed.path = 'entry7246.dat';
      });
      const files = {
        'source.py': prefix + 'greet()',
        'dep.py': '# generated\\ndef greet():\\n    return "Hello"',
        '.CodePapr/AGENTS.md': '# Team notes',
      };
      mock.setHandler('search_workspace_text', ({query}) => query === 'tailmarker'
        ? { matches: [{ path: 'large.log', line: 9900, column: 3, preview: '🚀 tailmarker' }], truncated: false }
        : responses.search_workspace_text);
      mock.setHandler('read_text_file', ({relativePath, aroundLine}) => {
        if (relativePath !== 'large.log') return { content: files[relativePath] || '' };
        if (aroundLine !== 9900) return { content: 'head of large file', truncatedByBytes: true, startLine: 1 };
        return {
          content: 'unchanged\\r\\n'.repeat(40) + '🚀 tailmarker\\n' + 'later\\n'.repeat(40),
          startLine: 9860, endLine: 9940, locationLine: 9900, truncatedByRange: true,
        };
      });
      let rejectWrite;
      mock.setHandler('write_text_file', ({relativePath}) => {
        if (relativePath === '.CodePapr/AGENTS.md') return new Promise((_, reject) => { rejectWrite = reject; });
      });
      mock.setHandler('fixture_fail_write', () => {
        rejectWrite(new Error('Fixture write denied'));
      });
      const methods = [];
      mock.setHandler('lsp_request', ({method, params}) => {
        methods.push(method);
        if (method === 'textDocument/definition' && params.textDocument.uri === 'file://' + path + '/source.py'
            && params.position.character === prefix.length) {
          return { message: { result: [{ uri: 'file://' + path + '/dep.py', range: {
            start: { line: 1, character: 4 }, end: { line: 1, character: 9 },
          }}] } };
        }
        return { message: { result: [] } };
      });
      mock.setHandler('fixture_methods', () => methods);
    })();`);
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Source link' })).toBeVisible();
});

function methods(page: Page) {
  return page.evaluate(() => window.__TAURI_INTERNALS__.invoke<string[]>('fixture_methods'));
}

test('a large file tree keeps the keyboard cursor and reveals files opened from search', async ({ page }) => {
  const tree = page.getByRole('tree');
  await expect(tree).toBeVisible();
  await page.evaluate(async () => {
    await window.__TAURI_INTERNALS__.invoke('fixture_many_files');
    window.dispatchEvent(new Event('focus'));
  });
  const active = tree.locator('[role="treeitem"][tabindex="0"]');
  await expect(active).toHaveAttribute('title', 'entry0.dat');
  await expect(active).toHaveAttribute('aria-setsize', '10000');
  expect(await tree.getByRole('treeitem').count()).toBeLessThan(100);
  await active.focus();
  await page.keyboard.press('End');
  await expect(active).toHaveAttribute('title', 'entry9999.dat');
  await expect(active).toBeFocused();
  await expect(active).toBeInViewport();
  await tree.evaluate((node) => { node.scrollTop = node.scrollHeight / 2; });
  await expect(tree.getByRole('treeitem', { name: 'entry5002.dat' })).toBeInViewport();
  await expect(active).toBeFocused();
  await page.keyboard.press('End');
  await expect(active).toBeInViewport();
  await page.keyboard.press('Home');
  await expect(active).toHaveAttribute('title', 'entry0.dat');
  await expect(active).toBeInViewport();
  const search = page.getByRole('searchbox');
  await search.fill('greet');
  await page.locator('.search-panel').getByRole('button', { name: 'Files' }).click();
  await expect(page.locator('.search-panel-item')).toHaveCount(1);
  await search.press('Enter');
  await expect(active).toHaveAttribute('title', 'entry7246.dat');
  await expect(active).toHaveAttribute('aria-selected', 'true');
  await expect(active).toBeInViewport();
  await expect(active).not.toBeFocused();
});

const lite = process.env.CODEPAPR_LITE === '1';
test(lite ? 'F12 keeps the current source open without a language server' :
  'F12 follows the selected file definition into a second workspace file', async ({ page }) => {
  const search = page.getByRole('searchbox');
  await search.fill('greet');
  await page.locator('.search-panel').getByRole('button', { name: 'Files' }).click();
  await expect(page.locator('.search-panel-item')).toHaveCount(1);
  await expect(page.locator('.search-panel-item p .text-warn')).toHaveText('greet');
  await search.press('Enter');
  const input = page.locator('.monaco-editor textarea.inputarea').first();
  if (lite) {
    await expect(input).toBeVisible({ timeout: 12000 });
    await input.press('F12');
    await expect(page.getByRole('button', { name: 'dep.py', exact: true })).toHaveCount(0);
    await expect(page.locator('.monaco-editor .view-lines')).toContainText('greet');
    expect(await methods(page)).toEqual([]);
    return;
  }
  await expect.poll(() => methods(page), { timeout: 12000 }).toContain('textDocument/documentSymbol');
  await input.press('F12');
  await expect.poll(() => methods(page)).toContain('textDocument/definition');
  await expect(page.getByRole('button', { name: 'dep.py', exact: true })).toBeVisible();
  await expect(page.locator('.monaco-editor .view-lines')).toContainText('Hello');
});

test('source previews find text without enabling replace or changing the session search', async ({ page }) => {
  await page.getByRole('button', { name: 'Source link' }).click();
  const editor = page.locator('.monaco-editor').first();
  const input = editor.locator('textarea.inputarea');
  await expect(input).toBeVisible({ timeout: 12000 });
  await input.press('Control+f');
  const finder = editor.locator('.find-widget[aria-hidden="false"]');
  const query = finder.locator('.find-part .input');
  await expect(query).toBeFocused();
  await query.fill('greet');
  await expect(finder.locator('.matchesCount')).toHaveText('1 of 1');
  await query.press('Control+h');
  await expect(finder.locator('.replace-part')).toBeHidden();
  await expect(query).toBeFocused();
  await query.press('Escape');
  await expect(finder).toHaveCount(0);
  await expect(input).toBeFocused();
  await expect(page.getByRole('searchbox')).toHaveValue('');
});

test('the file tab resumes reading without replaying an old search or reopening stale content', async ({ page }) => {
  await page.evaluate(() => {
    const mock = window.__CODEPAPR_E2E__;
    const lines = Array.from({ length: 260 }, (_, i) => '# line ' + (i + 1));
    lines[30] = '# findMarker';
    lines[259] = '# endMarker';
    mock.setHandler('read_text_file', ({ relativePath }) => ({ content: relativePath === 'source.py' ? lines.join('\n') : '' }));
    mock.setHandler('search_workspace_text', () => ({
      matches: [{ path: 'source.py', line: 31, column: 3, preview: '# findMarker' }], truncated: false,
    }));
  });
  const search = page.getByRole('searchbox');
  const session = page.getByRole('button', { name: 'Session', exact: true });
  const tab = page.getByRole('button', { name: 'source.py', exact: true });
  const input = page.locator('.monaco-editor textarea.inputarea');
  const line = page.locator('.monaco-editor .line-numbers.active-line-number');
  const text = page.locator('.monaco-editor .view-lines');
  await search.fill('findMarker');
  await page.locator('.search-panel').getByRole('button', { name: 'Files' }).click();
  await expect(page.locator('.search-panel-item')).toHaveCount(1);
  await search.press('Enter');
  await expect(line).toHaveText('31', { timeout: 12000 });
  await input.press('Control+End');
  await expect(text).toContainText('endMarker');
  await session.click();
  await expect(input).toHaveCount(0);
  await tab.click();
  await expect(text).toContainText('endMarker');
  await expect(line).toHaveText('260');
  await expect(tab).toBeFocused();
  await search.focus();
  await expect(page.locator('.search-panel-item')).toHaveCount(1);
  await search.press('Enter');
  await expect(line).toHaveText('31');
  await session.click();
  await page.evaluate(() => window.__CODEPAPR_E2E__.setHandler('read_text_file', () => ({ content: '# shortened' })));
  await tab.click();
  await expect(text).toContainText('shortened');
  await expect(line).toHaveText('1');
  await expect(text).not.toContainText('findMarker');
});

test('a source link leaves the Git comparison even for the same path', async ({ page }) => {
  await page.getByRole('button', { name: 'Git Delta' }).click();
  await page.getByRole('button', { name: /source\.py.*Expand/ }).click();
  await page.getByRole('button', { name: 'Diff in editor' }).click();
  await expect(page.locator('.monaco-diff-editor')).toBeVisible({ timeout: 12000 });
  await expect(page.getByText('Change Stat: +1/-1001', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Session', exact: true }).click();
  await page.getByRole('button', { name: 'Source link' }).click();
  await expect(page.locator('.monaco-editor .view-lines').first()).toContainText('greet()');
  await expect(page.locator('.monaco-diff-editor')).toHaveCount(0);
});

test('Git refresh and commit keep the editor in sync even with a previously cached source', async ({ page }) => {
  await page.evaluate(() => {
    const mock = window.__CODEPAPR_E2E__;
    let text = 'first()';
    mock.setHandler('read_text_file', ({ relativePath }) => ({ content: relativePath === 'source.py' ? text : '' }));
    mock.setHandler('snapshot_file_content', () => 'base()');
    mock.setHandler('fixture_edit', ({ value }: { value: string }) => { text = value; });
    mock.setHandler('git_commit', ({ pathspecs }) => {
      if (JSON.stringify(pathspecs) !== '["source.py"]') throw new Error('Unexpected commit selection');
      mock.setHandler('git_status', () => ({ available: true, isRepo: true, branch: 'main', entries: [] }));
      mock.setHandler('snapshot_file_content', () => text);
      return { ok: true, message: 'ok' };
    });
  });
  await page.getByRole('button', { name: 'Source link' }).click();
  const source = page.locator('.monaco-editor .view-lines').first();
  await expect(source).toContainText('first()', { timeout: 12000 });

  await page.getByRole('button', { name: 'Git Delta' }).click();
  await page.getByRole('button', { name: /source\.py.*Expand/ }).click();
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('fixture_edit', { value: 'second()' }));
  await page.getByRole('button', { name: 'Diff in editor' }).click();
  const diff = page.locator('.monaco-diff-editor');
  await expect(diff).toContainText('second()');
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('fixture_edit', { value: 'third()' }));
  await page.locator('section').filter({ has: page.getByRole('button', { name: 'Git Delta' }) }).last()
    .getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(diff).toContainText('third()');
  await page.locator('#workspace-git-commit-message').fill('Fixture change');
  await page.getByRole('button', { name: 'Commit Selected (1)' }).click();
  await expect(page.getByText('There are no uncommitted changes right now.')).toBeVisible();
  await expect(diff).toHaveCount(0);
  await expect(source).toContainText('third()');
});

test('a large file search opens the matched window and keeps absolute line numbers', async ({ page }) => {
  const search = page.getByRole('searchbox');
  await search.fill('tailmarker');
  await page.locator('.search-panel').getByRole('button', { name: 'Files' }).click();
  await expect(page.locator('.search-panel-item')).toHaveCount(1);
  await search.press('Enter');
  await expect(page.getByText(/starting at line 9860/)).toBeVisible({ timeout: 12000 });
  await expect(page.locator('.monaco-editor .view-lines')).toContainText('tailmarker');
  await expect(page.locator('.monaco-editor .line-numbers.active-line-number')).toHaveText('9900');
  await expect(page.locator('.monaco-editor .view-lines')).not.toContainText('head of large file');

  // After reading one line further, an external edit makes the whole file
  // small enough for the preview. Keep the user's position, not the old hit.
  const line = page.locator('.monaco-editor .line-numbers.active-line-number');
  await page.locator('.monaco-editor textarea.inputarea').press('ArrowDown');
  await expect(line).toHaveText('9901');
  const session = page.getByRole('button', { name: 'Session', exact: true });
  await session.focus();
  await page.evaluate(() => {
    const mock = window.__CODEPAPR_E2E__;
    const path = 'large.log';
    const content = 'row\n'.repeat(9899) + '🚀 tailmarker\nrefreshed row\n' + 'later\n'.repeat(40);
    mock.setHandler('read_text_file', ({ relativePath }) => ({ content: relativePath === path ? content : '' }));
    mock.setHandler('list_workspace_files', () => ({
      entries: [{ path, name: path, bytes: content.length, isDir: false }], truncated: false,
    }));
    window.dispatchEvent(new Event('focus'));
  });
  await expect(page.getByText(/starting at line 9860/)).toHaveCount(0);
  await expect(line).toHaveText('9901');
  await expect(page.locator('.monaco-editor .view-lines')).toContainText('refreshed row');
  await expect(session).toBeFocused();
});

test('editor replace is undoable and Escape closes find before the project dialog', async ({ page }) => {
  const opener = page.getByTitle(/^Edit \.CodePapr\/AGENTS\.md/);
  await opener.click();
  const modal = page.getByRole('dialog', { name: 'Project Config' });
  await expect(modal.getByRole('button', { name: 'Save Rules' })).toBeEnabled({ timeout: 12000 });
  const input = modal.locator('textarea.inputarea');
  await input.press('Control+f');
  const finder = modal.locator('.find-widget[aria-hidden="false"]');
  const query = finder.locator('.find-part .input');
  await expect(query).toBeFocused();
  await query.fill('Team');
  await expect(finder.locator('.matchesCount')).toHaveText('1 of 1');
  await query.press('Control+h');
  const replace = finder.locator('.replace-part .input');
  await expect(replace).toBeFocused();
  await replace.fill('Shared');
  await replace.press('Control+Alt+Enter');
  const content = modal.locator('.monaco-editor .view-lines');
  await expect(content).toContainText('Shared notes');
  await page.keyboard.press('Escape');
  await expect(finder).toHaveCount(0);
  await expect(input).toBeFocused();
  await input.press('Control+z');
  await expect(content).toContainText('Team notes');
  await input.press('Control+a');
  await input.press('Escape');
  await expect(input).toBeFocused();
  await input.dispatchEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, repeat: true });
  await expect(input).toBeFocused();
  await input.press('Escape');
  await expect(modal).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test('a successful save keeps undo history and protects subsequent changes when closing', async ({ page }) => {
  await page.evaluate(() => {
    const mock = window.__CODEPAPR_E2E__;
    const file = '.CodePapr/AGENTS.md';
    let disk = '# Team notes';
    const writes: string[] = [];
    mock.setHandler('read_text_file', ({ relativePath }: { relativePath: string }) => ({
      content: relativePath === file ? disk : '',
    }));
    mock.setHandler('write_text_file', ({ relativePath, content, expectedOriginal }: {
      relativePath: string; content: string; expectedOriginal?: { content: string };
    }) => {
      if (relativePath !== file || expectedOriginal?.content !== disk) throw new Error('Unexpected write');
      disk = content;
      writes.push(content);
    });
    mock.setHandler('fixture_writes', () => writes);
  });
  const opener = page.getByTitle(/^Edit \.CodePapr\/AGENTS\.md/);
  await opener.click();
  const modal = page.getByRole('dialog', { name: 'Project Config' });
  const input = modal.locator('textarea.inputarea');
  const view = modal.locator('.monaco-editor .view-lines');
  await expect(view).toContainText('Team notes', { timeout: 12000 });
  await input.press('Control+End');
  await page.keyboard.type('XYZ');
  await input.press('Control+s');
  await expect(modal.getByRole('status')).toHaveText('Saved');
  await input.press('Control+z');
  await expect(view).not.toContainText('XYZ');
  await expect(modal.getByRole('status')).toHaveText('Unsaved');
  let prompts = 0;
  page.on('dialog', dialog => ++prompts === 1 ? dialog.dismiss() : dialog.accept());
  await input.press('Escape');
  expect(prompts).toBe(1);
  await expect(view).toContainText('Team notes');
  await input.press('Escape');
  await expect(modal).toHaveCount(0);
  expect(prompts).toBe(2);
  await opener.click();
  await expect(view).toContainText('Team notesXYZ');
  expect(await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('fixture_writes'))).toEqual(['# Team notesXYZ']);
});

test('a failed project configuration save keeps the draft and its editor undo history', async ({ page }) => {
  await page.getByTitle(/^Edit \.CodePapr\/AGENTS\.md/).click();
  const save = page.getByRole('button', { name: 'Save Rules' });
  await expect(save).toBeEnabled({ timeout: 12000 });
  const input = page.locator('.monaco-editor textarea.inputarea').first();
  const view = page.locator('.monaco-editor .view-lines').first();
  await input.press('Control+End');
  await page.keyboard.type('XYZ');
  await expect(view).toContainText('XYZ');
  await save.click();
  await expect(page.getByRole('button', { name: /^Saving/ })).toBeDisabled();
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('fixture_fail_write'));
  await expect(page.getByRole('alert', { name: 'Fixture write denied' })).toBeVisible();
  await expect(view).toContainText('XYZ');
  await input.press('Control+z');
  await expect(view).not.toContainText('XYZ');
  await expect(view).toContainText('Team notes');
});

test('a project config confirmation cannot overwrite a newer revision', async ({ page }) => {
  await page.getByTitle(/^Edit \.CodePapr\/AGENTS\.md/).click();
  const modal = page.getByRole('dialog', { name: 'Project Config' });
  const input = modal.locator('.monaco-editor textarea.inputarea').first();
  await expect(input).toBeVisible({ timeout: 12000 });
  await input.press('Control+End');
  await page.keyboard.type(' draft');
  const view = modal.locator('.monaco-editor .view-lines').first();
  await expect(view).toContainText('Team notes draft');
  await page.evaluate(() => {
    const mock = window.__CODEPAPR_E2E__;
    let disk = 'External edit';
    mock.setHandler('read_text_file', () => ({ content: disk }));
    mock.setHandler('write_text_file', ({ content, expectedOriginal }: {
      content: string; expectedOriginal?: { content: string };
    }) => {
      disk = 'Newer edit';
      if (expectedOriginal && expectedOriginal.content !== disk) throw new Error('FILE_WRITE_CONFLICT: 文件已改变，请重新读取后再保存');
      disk = content;
    });
    mock.setHandler('fixture_disk', () => disk);
  });
  page.once('dialog', dialog => dialog.accept());
  await modal.getByRole('button', { name: 'Save Rules' }).click();
  await expect(modal.getByRole('alert')).toHaveText('File changed on disk. Review it and try again.');
  expect(await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('fixture_disk'))).toBe('Newer edit');
  await expect(view).toContainText('Team notes draft');
  await input.press('Control+z');
  await expect(view).toContainText('Team notes');
  await expect(view).not.toContainText('draft');
});

test('a command editor fits a short window and protects a replacement made on disk', async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 480 });
  await page.evaluate(() => {
    const command = '.CodePapr/commands/audit.MD';
    const mock = window.__CODEPAPR_E2E__;
    let source = 'Review current changes\n'.repeat(70) + 'Last line';
    mock.setHandler('list_workspace_files', ({ relativePath }: { relativePath: string }) => ({
      entries: relativePath === '.CodePapr/commands' ? [{ path: command }] : [], truncated: false,
    }));
    mock.setHandler('read_text_file', ({ relativePath }: { relativePath: string }) => ({
      content: relativePath === command ? source : '',
    }));
    mock.setHandler('fixture_replace', () => { source = 'Externally replaced'; });
    mock.setHandler('delete_workspace_file', () => { throw new Error('Must never delete the replacement'); });
  });
  await page.getByTitle(/^Edit \.CodePapr\/AGENTS\.md/).click();
  const modal = page.getByRole('dialog', { name: 'Project Config' });
  await modal.getByRole('button', { name: 'Commands', exact: true }).click();
  await expect(modal.getByRole('button', { name: '/audit', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const editor = modal.locator('.monaco-editor').first();
  await expect(editor.locator('.view-lines')).toContainText('Review current changes');
  await editor.locator('textarea.inputarea').press('Control+End');
  await page.keyboard.type('XYZ');
  await expect(editor.locator('.view-lines')).toContainText('Last lineXYZ');
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('fixture_replace'));
  page.once('dialog', dialog => dialog.accept());
  await modal.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(modal.getByRole('alert')).toContainText('File changed');
  await expect(editor.locator('.view-lines')).toContainText('Last lineXYZ');
  await expect(editor).toBeInViewport({ ratio: 0.98, timeout: 2500 });
  await expect(editor.locator('.view-line').filter({ hasText: 'Last lineXYZ' })).toBeInViewport();
});
