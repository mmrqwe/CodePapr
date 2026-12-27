import { test, expect } from './fixtures';
import { tauriMockInitScript } from './tauriMock';

test('a blank chat defers editor and compiler until highlighting and project indexing', async ({ page }) => {
  const requested = new Set<string>();
  page.on('request', (request) => requested.add(new URL(request.url()).pathname));
  await page.addInitScript(`${tauriMockInitScript}
    window.isTauri = true;
    window.__CODEPAPR_E2E__.setHandler('load_app_settings', () => ({
      settingsJson: JSON.stringify({ lang: 'en', apiMode: 'local', model: 'fixture-code' }),
    }));
  `);
  await page.goto('/');
  await expect(page.locator('#root button').first()).toBeVisible();

  const editor = '/src/components/MonacoTextEditor.tsx';
  const compiler = '/src/tools/workspaceProjectMapAst.ts';
  expect(requested.has(editor)).toBe(false);
  expect(requested.has(compiler)).toBe(false);
  expect(requested.has('/src/components/ProjectGraphKnowledgeGraph.tsx')).toBe(false);

  const source = 'export function greet(name: string) { return name; }';
  await page.evaluate(async (snippet) => {
    const agentModule = '/src/store/agentStore.ts';
    const { useAgentStore } = await import(agentModule);
    useAgentStore.setState({
      messages: [{
        id: 'code', role: 'assistant', timestamp: Date.now(),
        content: ['```ts', snippet, '```'].join('\n'),
      }],
    });
  }, source);
  const code = page.locator('pre code').first();
  await expect(code).toContainText(source);
  await expect(code.locator('span').first()).toBeVisible({ timeout: 15_000 });
  expect(requested.has(editor)).toBe(true);
  expect(requested.has(compiler)).toBe(false);

  const symbols = await page.evaluate(async (snippet) => {
    const toolsModule = '/src/tools/workspaceToolUtils.ts';
    const { extractProjectMapSymbols } = await import(toolsModule);
    return extractProjectMapSymbols('greeting.ts', snippet);
  }, source);
  expect(symbols).toContainEqual(expect.objectContaining({ name: 'greet', line: 1, exported: true }));
  expect(requested.has(compiler)).toBe(true);
});
