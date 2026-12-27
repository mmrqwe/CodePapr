import { log } from 'node:console';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { test, expect } from '@playwright/test';
import { tauriMockInitScript } from './tauriMock';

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
    const payload = readFileSync('dist' + file);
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
