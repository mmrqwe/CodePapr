import { log } from 'node:console';
import { readFileSync, readdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { test, expect } from '@playwright/test';
import { tauriMockInitScript } from './tauriMock';
import { openStreamingChat } from './streamingChat';

const lite = process.env.CODEPAPR_LITE === '1';
const dist = lite ? 'dist-lite' : 'dist';

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

// Run only against the bundled SPA. Check dependency boundaries, and report
// timings without making the build depend on the speed of a specific CPU.
test('cold start defers the editor, TypeScript and graph dependencies', async ({ browser, baseURL }, info) => {
  test.setTimeout(90_000);
  const origin = new URL(baseURL!).origin;
  const samples = [];
  const failures: string[] = [];
  const scripts = new Set<string>();
  for (let i = 0; i < 8; i += 1) {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    try {
      page.on('pageerror', error => failures.push(error.message));
      page.on('requestfailed', request => failures.push(request.url()));
      await page.route('**/*', route => new URL(route.request().url()).origin === origin
        ? route.continue() : route.abort());
      await page.addInitScript(tauriMockInitScript);
      await page.goto(origin, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#root button').first()).toBeVisible();
      const sample = await page.evaluate(async () => {
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        return {
          readyMs: Math.round(performance.now()),
          firstPaintMs: Math.round(performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? 0),
          js: performance.getEntriesByType('resource').map(e => new URL(e.name).pathname)
            .filter(path => path.endsWith('.js')),
        };
      });
      for (const file of sample.js) scripts.add(file);
      if (i > 0) samples.push(sample); // Warm the preview server once, never reuse a page cache.
      await expect(page.getByRole('dialog')).toBeVisible();
    } finally {
      await page.close();
    }
  }
  expect(failures).toEqual([]);
  expect(scripts.size).toBeGreaterThan(0);
  let bytes = 0;
  let gzipBytes = 0;
  for (const file of scripts) {
    expect(file).toMatch(/^\/assets\/[\w.-]+\.js$/);
    expect(file).not.toMatch(/MonacoTextEditor|workspaceProjectMapAst|ProjectGraphKnowledgeGraph|\bts\.worker/);
    const payload = readFileSync(dist + file);
    bytes += payload.length;
    gzipBytes += gzipSync(payload).length;
  }
  const report = {
    bytes, gzipBytes,
    medianFirstPaintMs: median(samples.map(sample => sample.firstPaintMs)),
    medianReadyMs: median(samples.map(sample => sample.readyMs)),
  };
  log('[production startup]', JSON.stringify(report));
  await info.attach('startup.json', { body: JSON.stringify({ ...report, samples }), contentType: 'application/json' });
});

test('ships editor and agent workers with only the language tools for this edition', () => {
  const assets = readdirSync(dist + '/assets');
  expect(assets.some(name => name.startsWith('editor.worker-'))).toBe(true);
  expect(assets.some(name => name.startsWith('agentRuntime.worker-'))).toBe(true);
  for (const chunk of ['ts.worker', 'css.worker', 'html.worker', 'json.worker', 'workspaceProjectMapAst']) {
    expect(assets.some(name => name.startsWith(chunk + '-')), chunk).toBe(!lite);
  }
  if (lite) {
    const nativeAnalysis = /['"](?:lsp_(?!edit\b)[a-z_]+|check_syntax|extract_file_symbols|resolve_symbols|agent_runtime_start)['"]/;
    for (const file of assets.filter(name => name.endsWith('.js'))) {
      const script = readFileSync(dist + '/assets/' + file, 'utf8');
      // Historical messages can mention the lsp_edit tool. No Lite code should call a native server.
      expect(script.match(nativeAnalysis)?.[0], file).toBeUndefined();
    }
  }
});

test('a streamed reply highlights code locally in the desktop webview', async ({ page }) => {
  const workers: string[] = [];
  page.on('worker', worker => workers.push(worker.url()));
  const code = ['```ts', 'export const greeting = "hello"', '```', '', '```json', '{"ready":true}', '```'];
  const { finish } = await openStreamingChat(page, code.join('\n'));
  await finish();
  for (const token of ['greeting', 'ready']) {
    const block = page.locator('pre code').filter({ hasText: token });
    await expect(block.locator('span').first()).toBeVisible({ timeout: 15_000 });
  }
  expect(workers.some(url => url.includes('agentRuntime.worker-'))).toBe(true);
});
