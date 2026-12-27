// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useToastStore } from '../store/toastStore';
import { getTranslation, type Lang } from '../utils/i18n';
import { MarkdownRenderer } from './MarkdownRenderer';

vi.mock('../store/themeStore', () => ({
  useThemeStore: (selector: (theme: object) => unknown) => selector({ resolvedThemeId: 'test', accent: null }),
}));
vi.mock('./MonacoTextEditor', () => ({ colorizeMarkdownCode: vi.fn(async () => '') }));

const open = vi.fn();
const writeText = vi.fn();
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  open.mockReset();
  writeText.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useToastStore.getState().clearToasts();
  vi.unstubAllGlobals();
});

async function render(content: string, canOpen = true, lang: Lang = 'en') {
  const props = { content, copyLabel: getTranslation(lang).copy, lang, onOpenWorkspacePath: canOpen ? open : undefined };
  await act(async () => root.render(<MarkdownRenderer {...props} />));
}

it('opens generated summary links and inline code paths, without nesting a file button in an existing link', async () => {
  await render([
    '[summary](codepapr-file:src%2Fmy%20file.ts)',
    '`src/main.ts:42`',
    '`./README.md`',
    '`./目录/组件.tsx#L3C5`',
    '[`src/static.ts`](https://example.invalid/docs)',
    '`not-a-file`',
  ].join(' · '));
  const buttons = [...container.querySelectorAll('button')];
  expect(buttons.map(b => b.textContent)).toEqual(['summary', 'src/main.ts:42', './README.md', './目录/组件.tsx#L3C5']);
  for (const button of buttons) button.click();
  expect(open.mock.calls).toEqual([['src/my file.ts'], ['src/main.ts'], ['README.md'], ['目录/组件.tsx']]);
  expect(container.querySelector('a')?.getAttribute('href')).toBe('https://example.invalid/docs');
  expect(container.querySelector('a button')).toBeNull();
});

it('never sends malformed, absolute or parent paths to the workspace, and keeps the default URL filter', async () => {
  await render([
    '[up](codepapr-file:%2e%2e%2Fnotes.txt)',
    '[drive](codepapr-file:C%3A%5Cprivate.txt)',
    '[root](codepapr-file:%2Fhome%2Fprivate.txt)',
    '[bad](codepapr-file:src%2F%FF.ts)',
    '[script](javascript:alert%281%29)',
    '![img](codepapr-file:src%2Ffile.png)',
    '`../notes.txt`',
  ].join(' · '));
  expect(container.querySelector('button, a[href], img[src]')).toBeNull();
  expect(container.textContent).toContain('up');
  await render('[summary](codepapr-file:src%2Findex.ts)', false);
  expect(container.querySelector('button, a[href]')).toBeNull();
  expect(container.textContent).toContain('summary');
});

it('copies fenced code byte-for-byte without rewriting template strings or explicit inline links', async () => {
  const code = 'const target = `src/file.ts`;\nconsole.log(target);';
  await render('```js\n' + code + '\n```');
  expect(container.querySelector('pre')?.textContent).toBe(code);
  await act(async () => container.querySelector('button')!.click());
  expect(writeText).toHaveBeenCalledWith(code);
  expect(useToastStore.getState().toasts.at(-1)).toMatchObject({ variant: 'success', message: 'Copied' });
});

it('offers copy on single-line fences with no language and reports a clipboard denial without text leakage', async () => {
  writeText.mockRejectedValueOnce(new Error('fixture data from denied copy'));
  await render('```\nfixture data\n```', false, 'zh-TW');
  expect(container.querySelector('button')?.textContent).toBe('複製');
  await act(async () => container.querySelector('button')!.click());
  expect(writeText).toHaveBeenCalledWith('fixture data');
  expect(useToastStore.getState().toasts.at(-1)).toMatchObject({ variant: 'error', message: '複製失敗' });
  expect(JSON.stringify(useToastStore.getState().toasts)).not.toContain('fixture data');
});
