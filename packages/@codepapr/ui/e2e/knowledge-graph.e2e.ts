import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { tauriMockInitScript } from './tauriMock';

const graphSettingsTab = process.env.CODEPAPR_LITE === '1' ? 'Knowledge Graph' : 'LSP';

const projectGraph = {
  nodes: [
    { id: 'file:a', kind: 'file', path: 'src/main.ts', label: 'main.ts', entryPoint: true },
    { id: 'file:b', kind: 'file', path: 'src/中文.ts', label: '中文.ts' },
    { id: 'file:c', kind: 'file', path: 'test/main.test.ts', label: 'main.test.ts', fileType: 'test' },
    { id: 'sym:a', kind: 'symbol', path: 'src/main.ts', label: 'start', symbol: { kind: 'function', line: 6 } },
    { id: 'sym:b', kind: 'symbol', path: 'src/中文.ts', label: 'connect', symbol: { kind: 'function', line: 20 } },
  ],
  edges: [
    { id: 'import', from: 'file:a', to: 'file:b', kind: 'imports' },
    { id: 'test', from: 'file:c', to: 'file:a', kind: 'tested_by' },
    { id: 'call', from: 'sym:a', to: 'sym:b', kind: 'calls' },
  ],
  summary: { files: 3, symbols: 2, edges: 3, testFiles: 1, testedBy: 1, imports: 1, calls: 1, entryPoints: 1 },
};

type Scenario = 'cached' | 'slow' | 'analysis' | 'large';

async function boot(page: Page, scenario: Scenario = 'cached') {
  await page.addInitScript(`${tauriMockInitScript}
    (() => {
      const mock = window.__CODEPAPR_E2E__;
      mock.setHandler('ensure_default_project', () => ({ path: '/fixture/graph' }));
      mock.setHandler('load_app_settings', () => ({ settingsJson: JSON.stringify({
        lang: 'en', apiMode: 'local', model: 'graph-fixture', lspDisabledFamilies: ['typescript'],
      }) }));
      const scenario = '${scenario}';
      const projectGraph = ${JSON.stringify(projectGraph)};
      if (scenario === 'large') {
        for (let i = 0; i < 1280; i++) {
          projectGraph.nodes.push({ id: 'extra' + i, kind: 'file', path: 'other/module' + i + '.ts', label: 'module' + i });
        }
      }
      let cache = scenario === 'analysis' ? null : JSON.stringify({ projectGraph });
      mock.setHandler('load_projectgraph_cache', () => cache);
      mock.setHandler('save_projectgraph_cache', ({ cacheData }) => {
        cache = cacheData;
        window.builtGraph = JSON.parse(cache).projectGraph;
      });
      mock.setHandler('load_sessions', () => ({ sessionsJson: '[]' }));
      mock.setHandler('load_all_project_meta', () => ({ metaJson: '{}' }));
      mock.setHandler('load_archived_sessions', () => ({ sessionsJson: '[]' }));
      mock.setHandler('load_project_state', () => ({ stateJson: null }));
      mock.setHandler('snapshot_ensure', () => ({ ready: true }));
      mock.setHandler('load_checkpoint_records', () => []);
      mock.setHandler('load_session_messages', () => ({ messagesJson: '[]' }));
      mock.setHandler('save_message_batch', () => ({ revision: 'f'.repeat(64) }));
      const sources = {
        'main.ts': "import { run } from './utils';\\nexport function main() { run(); }",
        'utils.ts': 'export function run() {}\\nfunction unusedOne() {}\\nfunction unusedTwo() {}',
      };
      mock.setHandler('read_text_file', ({ relativePath }) => {
        const content = sources[relativePath] ?? Array.from({ length: 24 }, (_, i) =>
          i === 19 ? 'export function connect() {}' : '// line ' + (i + 1)).join('\\n');
        const totalLines = content.split('\\n').length;
        return { path: relativePath, content, totalLines, startLine: 1, endLine: totalLines };
      });
      const entries = scenario === 'analysis' ? Object.keys(sources) : scenario === 'slow' ? ['test.ts'] : [];
      mock.setHandler('list_workspace_files', () => ({
        root: '', entries: entries.map((path) => ({ path, name: path, bytes: 42, isDir: false })), truncated: false,
      }));
      mock.setHandler('read_text_files_batch', () => {
        if (scenario === 'analysis') return entries.map(path => ({ path, content: sources[path], bytes: sources[path].length }));
        window.slowGraphStarted = true;
        return new Promise(() => {});
      });
      mock.setHandler('list_background_processes', () => []);
      mock.setHandler('scan_workspace_apps', () => []);
    })();
  `);
  await page.goto('/');
}

async function openSettings(page: Page, scenario: Scenario = 'cached') {
  await boot(page, scenario);
  await page.locator('button[title="Open settings"],button[aria-label="Open settings"]').first().click();
  await page.getByRole('button', { name: graphSettingsTab, exact: true }).click();
  await page.getByRole('button', { name: 'Open knowledge graph' }).click();
  return page.getByRole('dialog', { name: 'Knowledge Graph', exact: true });
}

test('an unfinished project analysis never intercepts the editor or chat', async ({ page }) => {
  await boot(page, 'slow');
  const graphTab = page.getByRole('button', { name: 'ProjectGraph', exact: true });
  await expect(graphTab).toBeVisible();
  await page.waitForFunction(() => Reflect.get(window, 'slowGraphStarted'));
  const composer = page.locator('textarea').last();
  await composer.click({ timeout: 3500 });
  await composer.fill('keep this draft while indexing');
  await graphTab.click();
  await expect(page.getByText('Reading project files', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(graphTab).toHaveAttribute('aria-busy', 'false');
  await expect(page.getByRole('region', { name: 'Project Insights' })
    .getByRole('button', { name: 'Refresh', exact: true })).toBeVisible();
  await expect(composer).toHaveValue('keep this draft while indexing');
  await page.getByRole('button', { name: 'Folder', exact: true }).click();
  await page.getByText('test.ts', { exact: true }).first().click();
  await expect(page.locator('.monaco-editor').first()).toContainText('connect');
});

test('the graph renders, filters real nodes and closes independently of settings', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const graph = await openSettings(page);
  await expect(graph).toBeVisible();
  const connect = graph.getByRole('button', { name: /^connect.*中文/ });
  await expect(connect).toBeVisible();
  await connect.click();
  const details = graph.getByRole('region', { name: 'Node details' });
  await expect(details).toContainText('src/中文.ts');
  await details.getByRole('button', { name: /start/ }).press('Enter');
  await expect(details).toContainText('src/main.ts');
  await expect(details.getByRole('heading', { name: 'start' })).toBeFocused();
  await details.getByRole('button', { name: 'Focus neighborhood' }).press('Enter');
  await expect(graph.getByRole('searchbox')).toBeFocused();
  await expect(graph.getByRole('button', { name: 'Back to full graph' })).toBeVisible();
  await expect(connect).toBeVisible();
  await graph.getByRole('button', { name: 'Back to full graph' }).press('Enter');
  await expect(graph.getByRole('searchbox')).toBeFocused();
  const calls = graph.getByRole('checkbox', { name: 'Cross-file calls' });
  await calls.uncheck();
  await expect(connect).toHaveCount(0);
  await calls.check();
  await expect(connect).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(graph).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Open knowledge graph' })).toBeFocused();
  expect(errors).toEqual([]);
});

test('keyboard search selects a symbol and opens its source line on request', async ({ page }) => {
  const graph = await openSettings(page);
  const search = graph.getByPlaceholder('Search nodes…');
  await search.fill('cnct');
  await search.press('Control+Enter');
  await search.dispatchEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 229 });
  await expect(graph.getByRole('region', { name: 'Node details' })).toHaveCount(0);
  await search.press('Enter');
  const details = graph.getByRole('region', { name: 'Node details' });
  await expect(details).toContainText('connect');
  await expect(details).toContainText('src/中文.ts');
  await details.getByRole('button', { name: 'Open file' }).click();
  const editor = page.locator('.monaco-editor').first();
  await expect(editor).toContainText('connect');
  await expect(editor.locator('.line-numbers.active-line-number')).toHaveText('20');
  await expect(graph).toHaveCount(0);
});

test('a graph jump waits for unsaved settings, including a failed save and retry', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => {
    let attempts = 0;
    window.__CODEPAPR_E2E__.setHandler('save_app_settings', () => {
      if (!attempts++) throw new Error('Fixture disk full');
      return { revision: '2' };
    });
  });
  const settings = page.getByRole('dialog').first();
  const tools = settings.getByRole('combobox', { name: 'Agent tools' });
  const open = page.locator('button[title="Open settings"],button[aria-label="Open settings"]').first();
  await open.click();
  await tools.selectOption('minimal');
  await settings.getByRole('button', { name: graphSettingsTab, exact: true }).click();
  const opener = settings.getByRole('button', { name: 'Open knowledge graph' });
  await opener.press('Enter');
  const graph = page.getByRole('dialog', { name: 'Knowledge Graph', exact: true });
  await graph.getByRole('searchbox').fill('connect');
  await page.keyboard.press('Enter');
  await graph.getByRole('button', { name: 'Open file' }).press('Enter');
  await expect(opener).toBeFocused();
  await expect(page.getByText(/Save or cancel to open the file/)).toBeVisible();
  const general = settings.getByRole('button', { name: 'General', exact: true });
  await general.click();
  const save = settings.getByRole('button', { name: 'Save', exact: true });
  await save.press('Enter');
  await expect(settings.getByRole('alert')).toContainText('Fixture disk full');
  await expect(tools).toHaveValue('minimal');
  const editor = page.locator('.monaco-editor').first();
  await expect(editor).toHaveCount(0);
  await save.press('Enter');
  await expect(settings).toHaveCount(0);
  await expect(editor.locator('.line-numbers.active-line-number')).toHaveText('20');
  await expect(editor.locator(':focus')).toHaveCount(1);
  await open.click();
  await expect(general).toBeFocused();
  await expect(tools).toHaveValue('minimal');
});

test('insights distinguish a file from its entry symbol and jump between lines of the same file', async ({ page }) => {
  await boot(page, 'analysis');
  await page.getByRole('button', { name: 'ProjectGraph', exact: true }).click();
  const insights = page.getByRole('region', { name: 'Project Insights' });
  await expect(insights.getByText('depended by 1', { exact: true })).toBeVisible();
  await expect(insights.getByRole('button', { name: 'main.ts', exact: true })).toBeVisible();
  const editor = page.locator('.monaco-editor').first();
  for (const [name, line] of [[/unusedTwo/, '3'], [/unusedOne/, '2'], [/main · main\.ts:L2/, '2']] as const) {
    await insights.getByRole('button', { name }).press('Enter');
    await expect(editor.locator('.line-numbers.active-line-number')).toHaveText(line);
  }
  await expect(editor).toContainText('export function main');
});

test('project analysis, cache and visualization run through the two real workers', async ({ page }) => {
  const workers: string[] = [];
  page.on('worker', (worker) => workers.push(worker.url()));
  const graph = await openSettings(page, 'analysis');
  await expect(graph.getByRole('button', { name: /^main\.ts ·/ })).toBeVisible();
  await expect(graph.getByRole('button', { name: /^utils\.ts ·/ })).toBeVisible();
  await expect(graph.getByText('Imports', { exact: true })).toBeVisible();
  expect(workers.some((url) => url.includes('projectGraphWorker'))).toBe(true);
  expect(workers.some((url) => url.includes('layout.worker'))).toBe(true);
  // The graph records the module and the resolved named binding separately.
  const imports = await page.evaluate(() => {
    const graph = Reflect.get(window, 'builtGraph');
    return graph.edges.filter((e: { kind: string }) => e.kind === 'imports')
      .map((e: { to: string }) => graph.nodes.find((n: { id: string }) => n.id === e.to).label).sort();
  });
  expect(imports).toEqual(['run', 'utils.ts']);
});

test('a search result beyond the display cap can still be focused and opened', async ({ page }) => {
  const graph = await openSettings(page, 'large');
  await expect(graph.getByText(/Showing a subset/)).toBeVisible();
  await expect(graph.locator('svg[data-knowledge-graph] [role=button]')).toHaveCount(1200);
  const search = graph.getByPlaceholder('Search nodes…');
  await search.fill('module1279');
  await search.press('Enter');
  await expect(graph.getByRole('button', { name: 'module1279 · other/module1279.ts' })).toBeVisible();
  await expect(graph.getByRole('region', { name: 'Node details' })).toContainText('other/module1279.ts');
  await graph.getByRole('button', { name: 'Back to full graph' }).click();
  await expect(graph.getByText(/Showing a subset/)).toBeVisible();
});
