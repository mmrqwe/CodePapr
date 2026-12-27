import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import postcssConfig from '../packages/@codepapr/ui/postcss.config.js';

const loadUI = createRequire(new URL('../packages/@codepapr/ui/package.json', import.meta.url));

it('generates the UI layout and theme utilities when built from the repository root', async () => {
  const postcss = loadUI('postcss');
  const tailwind = loadUI('tailwindcss');
  const { root } = await postcss([tailwind(postcssConfig.plugins.tailwindcss)])
    .process('@tailwind utilities;', { from: undefined });
  const selectors = new Set();
  root.walkRules(rule => { selectors.add(rule.selector); });
  for (const selector of ['.flex', '.fixed', '.min-w-0', '.sr-only', '.text-fg']) {
    expect(selectors.has(selector), selector).toBe(true);
  }
}, 15_000);
