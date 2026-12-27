import { expect, test, type Page } from './fixtures';
import { tauriMockInitScript } from './tauriMock';

test.use({ viewport: { width: 1000, height: 680 } });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(`${tauriMockInitScript}
    (() => {
      const mock = window.__CODEPAPR_E2E__;
      const settings = { lang: 'en', apiMode: 'local', model: 'fixture-search' };
      mock.setHandler('load_app_settings', () => ({ settingsJson: JSON.stringify(settings) }));
      mock.setHandler('ensure_default_project', () => ({ path: '/fixture/search' }));
      mock.setHandler('load_sessions', () => ({ sessionsJson: '[]' }));
      mock.setHandler('load_all_project_meta', () => ({ metaJson: '{}' }));
      mock.setHandler('load_project_state', () => ({ stateJson: null }));
      mock.setHandler('snapshot_ensure', () => ({ ready: true }));
      mock.setHandler('read_memory_file', () => ({ content: '# Fixture memory', revision: '1'.repeat(64) }));
      mock.setHandler('list_background_processes', () => []);
      mock.setHandler('list_workspace_files', () => ({ root: '', entries: [], truncated: false }));
      let offline = true;
      mock.setHandler('search_workspace_text', ({query}) => {
        if (offline) {
          offline = false;
          throw new Error('Fixture offline');
        }
        return {
          query, matches: Array.from({ length: 30 }, (_, i) => ({
            path: 'notes/' + i + '.txt', line: 2, column: 1, preview: 'search marker',
          })), truncated: true, skippedFiles: 2,
        };
      });
      mock.setHandler('search_workspace_paths', ({query}) => ({
        query, matches: [
          { path: 'marker', name: 'marker', isDir: true },
          { path: 'notes/marker.txt', name: 'marker.txt', isDir: false },
        ], truncated: false,
      }));
      let release;
      const preview = new Promise(resolve => { release = () => resolve({ content: 'Sample preview' }); });
      mock.setHandler('read_text_file', ({relativePath}) =>
        relativePath === 'notes/marker.txt' ? preview : { content: '' });
      mock.setHandler('fixture-release-preview', release);
    })();`);
  await page.goto('/');
  await expect(page.getByRole('searchbox', { name: 'Search…' })).toBeVisible();
});

test('project search can retry, scroll matches and open a file by keyboard', async ({ page }) => {
  const search = page.getByRole('searchbox');
  const panel = page.locator('.search-panel');
  await search.fill('marker');
  await panel.getByRole('button', { name: 'Files' }).click();
  await expect(panel.getByRole('alert')).toContainText('Fixture offline');
  await panel.getByRole('button', { name: 'Retry' }).click();
  await expect(search).toBeFocused();
  await expect(panel.getByRole('status')).toHaveText('30 results');
  await expect(panel).toContainText('Some results were omitted');
  await expect(panel).toContainText('Skipped 2');
  // Keep the pointer over a row. Keyboard scrolling must not reselect
  // whichever row happens to land under the stationary pointer.
  await panel.locator('.search-panel-item').first().hover();
  await search.press('ArrowUp');
  const last = panel.locator('.search-panel-item.selected');
  await expect(last).toContainText('29.txt');
  await expect(last).toBeInViewport();
  await expect(panel).toBeInViewport({ ratio: 1 });
  await panel.getByRole('button', { name: 'Name', exact: true }).click();
  await expect(search).toBeFocused();
  await expect(panel.getByRole('status')).toHaveText('1 result');
  await search.press('Enter');
  await expect(panel).toBeHidden();
  await expect(page.getByText('marker.txt', { exact: true })).toBeVisible();
  await search.click();
  await expect(panel).toBeVisible();
  // Reopening search while the file is loading must keep the next keystrokes.
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('fixture-release-preview'));
  await expect(page.locator('.monaco-editor .view-lines')).toContainText('Sample preview');
  await expect(panel.getByRole('status')).toHaveText('1 result');
  await expect(search).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
});

test('the process panel confirms an app stop, retries and sends only the displayed processes', async ({ page }) => {
  await page.evaluate(() => {
    const mock = (window as unknown as {
      __CODEPAPR_E2E__: { setHandler(name: string, handler: (args: unknown) => unknown): void };
    }).__CODEPAPR_E2E__;
    const row = {
      pid: 77, startedAt: 1234, appDir: '/fixture/search/.CodePapr/apps/demo', command: 'Demo backend',
      args: [], logTail: 'Fixture running', workspacePath: '/fixture/search',
    };
    let running = true;
    mock.setHandler('list_background_processes', () => running ? [row] : []);
    mock.setHandler('stop_background_process', () => ({ stopped: false, reason: 'kill-failed', pid: 77 }));
    mock.setHandler('stop_all_background_processes', (args) => {
      const { processes, workspacePath } = args as {
        processes?: Array<{ pid: number; startedAt: number }>; workspacePath: string;
      };
      if (workspacePath !== row.workspacePath || processes?.length !== 1 ||
          processes[0].pid !== row.pid || processes[0].startedAt !== row.startedAt) {
        throw new Error('Process identity missing');
      }
      running = false;
      return { stopped: 1, failed: 0 };
    });
  });
  await page.getByTitle('Manually refresh the background process list for this workspace.').click();
  await expect(page.getByText('PID 77', { exact: true })).toBeVisible();
  const confirmations: string[] = [];
  page.on('dialog', async dialog => { confirmations.push(dialog.message()); await dialog.accept(); });
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Process 77');
  await page.getByRole('button', { name: 'Stop All' }).click();
  await expect(page.getByText('No running processes')).toBeVisible();
  expect(confirmations).toEqual([expect.stringContaining('Demo backend'), expect.stringContaining('Demo backend')]);
});

test('a tag-heavy skill catalog leaves room for the listing, details and keyboard return', async ({ page }) => {
  let reads = 0;
  await page.route('https://**/*', route => {
    if (!route.request().url().endsWith('/SKILL.md')) return route.abort();
    return ++reads === 1 ? route.fulfill({ status: 200, body: '# Fixture skill' }) : route.fulfill({ status: 503 });
  });
  await page.evaluate(() => {
    const mock = window.__CODEPAPR_E2E__;
    const catalog = Array.from({ length: 25 }, (_, i) => ({
      id: 'skill-' + i, name: 'skill-' + i, title: 'Fixture skill ' + i, description: 'A test skill for writing',
      tags: Array.from({ length: 8 }, (_, j) => 'fixture-tag-' + (i * 8 + j)),
      verified: true, sourceRepo: 'https://github.com/zerone-agent/agent-use-skills',
      isPlugin: false, websiteUrl: '', features: [],
    }));
    mock.setHandler('cache_get', ({ key }: { key: string }) => key.includes('skillmarket') ? JSON.stringify(catalog) : null);
    mock.setHandler('read_text_file', ({ relativePath }: { relativePath: string }) => ({
      content: relativePath.endsWith('skills-lock.json') ? '{"version":1,"skills":{}}' : '',
    }));
  });
  await page.getByTitle(/^Edit \.CodePapr\/AGENTS\.md/).click();
  await page.getByRole('button', { name: 'Skills', exact: true }).click();
  const browse = page.getByRole('button', { name: 'Browse Market' });
  await browse.click();
  await page.setViewportSize({ width: 760, height: 480 });
  const first = page.getByRole('button', { name: 'Fixture skill 0', exact: true });
  await expect(first).toBeInViewport();
  const market = page.getByRole('dialog', { name: 'Skill Market' });
  await expect(market).toBeInViewport({ ratio: 1 });
  await first.press('Enter');
  const back = market.getByRole('button', { name: 'Back to results' });
  await expect(back).toBeFocused();
  await expect(back).toBeInViewport();
  await expect(market.locator('pre')).toHaveText('# Fixture skill');
  const install = market.getByRole('button', { name: 'Install', exact: true }).last();
  await expect(install).toBeInViewport();
  await install.press('Enter');
  await expect(market.getByRole('alert').last()).toContainText('503');
  const retry = market.getByRole('button', { name: 'Retry', exact: true }).last();
  await expect(retry).toBeFocused();
  await expect(retry).toBeInViewport();
  expect(reads).toBe(2);
  await page.keyboard.press('Escape');
  await expect(back).toBeHidden();
  await expect(first).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(market).toBeHidden();
  await expect(browse).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Project Config' })).toBeHidden();
});

test('project stats can be opened, sorted and retried by keyboard without losing the previous result', async ({ page }) => {
  await page.evaluate(() => {
    let reads = 0;
    window.__CODEPAPR_E2E__.setHandler('load_checkpoint_records', () => []);
    window.__CODEPAPR_E2E__.setHandler('compute_project_stats', () => {
      if (++reads === 2) throw new Error('Fixture scan failed');
      const values = { files: 1, code: 10, blank: 0, comment: 0 };
      return {
        totalFiles: 2, totalDirectories: 1, textFiles: 2, codeFiles: 2, skippedFiles: 0,
        totalLines: 30, codeLines: 30, blankLines: 0, commentLines: 0,
        languages: [{ id: 'typescript', lines: 20, ...values }, { id: 'python', lines: 10, ...values }],
        largestFile: null, truncated: false, directoryBreakdown: [], fileSizeDistribution: [],
        codeRatio: { code: 30, config: 0, doc: 0 },
        avgMetrics: { avgLinesPerFile: 15, medianLinesPerFile: 15, maxLinesPerFile: 20, totalTextFiles: 2 },
      };
    });
  });
  const opener = page.getByRole('button', { name: 'Stats', exact: true });
  await opener.click();
  const modal = page.getByRole('dialog');
  const cache = modal.getByRole('tab', { name: 'Cache Stats' });
  await cache.press('ArrowRight');
  const project = modal.getByRole('tab', { name: 'Project Stats' });
  await expect(project).toBeFocused();
  await expect(project).toHaveAttribute('aria-selected', 'true');
  const sort = modal.getByRole('columnheader', { name: 'Language', exact: true });
  await sort.getByRole('button').press('Enter');
  await expect(sort).toHaveAttribute('aria-sort', 'ascending');
  const row = modal.locator('tbody tr').first();
  await expect(row).toContainText('Python');
  const retry = modal.getByRole('button', { name: 'Recount', exact: true }).first();
  await retry.press('Enter');
  await expect(modal.getByRole('alert')).toContainText('Fixture scan failed');
  await expect(row).toContainText('Python');
  await retry.press('Enter');
  await expect(modal.getByRole('alert')).toHaveCount(0);
  await project.press('Escape');
  await expect(modal).toBeHidden();
  await expect(opener).toBeFocused();
});

test('project memory retains unsaved text while inspecting context and prompts before discard', async ({ page }) => {
  await page.evaluate(async () => {
    const agentModule = '/src/store/agentStore.ts';
    const { useAgentStore } = await import(agentModule);
    useAgentStore.setState({
      activeSessionId: 'fixture', computeContextSnapshot: async () => undefined,
      _latestContextSnapshot: {
        sessionId: 'fixture', snapshot: {
          round: 1, model: 'fixture',
          messages: [{ role: 'assistant', stage: 'conversation', estimatedTokens: 4, content: 'Fixture answer' }],
          toolNames: [], toolsTokenEstimate: 0, totalTokens: 4,
          tokensByStage: { 'stable-prefix': 0, 'session-state': 0, conversation: 4 }, capturedAt: 1,
        },
      },
    });
  });
  await page.getByRole('button', { name: 'Stats', exact: true }).click();
  const modal = page.getByRole('dialog');
  await modal.getByRole('tab', { name: 'View context' }).click();
  const bar = modal.locator('button[aria-controls="gantt-detail-msg-0"]');
  await bar.press('Enter');
  await expect(bar).toHaveAttribute('aria-expanded', 'true');
  await expect(modal.locator('#gantt-detail-msg-0 pre')).toHaveText('Fixture answer');
  const memory = modal.getByRole('button', { name: 'Project Memory', exact: true });
  await memory.click();
  const draft = modal.getByRole('textbox', { name: 'Project Memory' });
  await expect(draft).toHaveValue('# Fixture memory');
  await draft.fill('# Edited');
  await modal.getByRole('button', { name: 'View context', exact: true }).click();
  await memory.click();
  await expect(draft).toHaveValue('# Edited');
  const decisions: string[] = [];
  page.on('dialog', async dialog => {
    decisions.push(dialog.message());
    if (decisions.length === 1) await dialog.dismiss();
    else await dialog.accept();
  });
  await page.keyboard.press('Escape');
  await expect(modal).toBeVisible();
  await expect(draft).toHaveValue('# Edited');
  await page.keyboard.press('Escape');
  await expect(modal).toBeHidden();
  expect(decisions).toEqual(['Discard unsaved changes to project memory?', 'Discard unsaved changes to project memory?']);
});

test('assistant code copies as written and its summary opens the linked workspace file', async ({ page, context }) => {
  const code = 'const target = `notes/marker.txt`;';
  await page.evaluate(async (source) => {
    const agentModule = '/src/store/agentStore.ts';
    const { useAgentStore } = await import(agentModule);
    const mock = (window as unknown as {
      __CODEPAPR_E2E__: { setHandler(name: string, handler: () => unknown): void };
    }).__CODEPAPR_E2E__;
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async (value: string) => { copied = value; },
    } });
    mock.setHandler('fixture_copied', () => copied);
    useAgentStore.setState({
      messages: [{
        id: 'fixture-summary', role: 'assistant', timestamp: Date.now(),
        content: ['[Change summary](codepapr-file:notes%2Fmarker.txt)', '', '```ts', source, '```'].join('\n'),
      }],
    });
  }, code);
  const answer = page.locator('.markdown-body').filter({ hasText: 'Change summary' });
  await answer.getByRole('button', { name: 'Copy' }).click();
  expect(await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('fixture_copied'))).toBe(code);
  await answer.getByRole('button', { name: 'Change summary' }).click();
  await expect(page.getByText('marker.txt', { exact: true })).toBeVisible();
  expect(context.pages()).toEqual([page]);
});

async function paneOverflow(page: Page) {
  return page.getByRole('separator').evaluateAll(dividers => dividers
    .filter(d => d.hasAttribute('aria-orientation') && d.nextElementSibling)
    .map(divider => {
      const parent = divider.parentElement!.getBoundingClientRect();
      const second = divider.nextElementSibling!.getBoundingClientRect();
      return divider.getAttribute('aria-orientation') === 'vertical'
        ? second.right - parent.right
        : second.bottom - parent.bottom;
    })
    .reduce((max, overflow) => Math.max(max, overflow), 0));
}

test('nested panes fit when dragged to their limits and after resizing the window', async ({ page }) => {
  const outer = page.locator('[role="separator"][aria-orientation="vertical"]').first();
  await expect(outer).toBeVisible();
  await expect.poll(() => paneOverflow(page)).toBeLessThan(1);
  const bounds = (await outer.boundingBox())!;
  await page.mouse.move(bounds.x + 3, bounds.y + 40);
  await page.mouse.down();
  await page.mouse.move(925, 40);
  await page.mouse.up();
  await expect.poll(() => paneOverflow(page)).toBeLessThan(1);
  await expect.poll(async () => (await outer.boundingBox())!.x).toBeGreaterThan(bounds.x);
  await page.setViewportSize({ width: 1320, height: 760 });
  await outer.press('Home');
  await expect.poll(async () => (await outer.boundingBox())!.x).toBeCloseTo(200, 0);
  await outer.press('ArrowRight');
  await expect.poll(async () => (await outer.boundingBox())!.x).toBeGreaterThan(200);
  await page.setViewportSize({ width: 1000, height: 680 });
  await expect.poll(() => paneOverflow(page)).toBeLessThan(1);
});
