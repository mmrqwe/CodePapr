// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useAgentStore } from '../store/agentStore';
import type { GitFileSelection } from '../utils/workspaceGitPanel';
import { CodePreviewPanel } from './CodePreviewPanel';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('./monacoPreviewActions', () => ({}));
vi.mock('./MonacoTextEditor', () => ({ MonacoTextEditor: () => null }));
vi.mock('./MonacoDiffEditor', () => ({
  MonacoDiffEditor: ({ modifiedValue }: { modifiedValue: string }) => <textarea readOnly value={modifiedValue} />,
}));

const mock = vi.mocked(invoke);
const file: GitFileSelection = { path: 'index.ts', mode: 'unstaged', indexStatus: '', worktreeStatus: 'M' };
const staged: GitFileSelection = { ...file, mode: 'staged', indexStatus: 'M' };
const refresh = () => act(async () => {
  useAgentStore.setState(s => ({ workspaceMutationVersion: s.workspaceMutationVersion + 1 }));
});
let root: Root;
let container: HTMLDivElement;
const editor = () => container.querySelector('textarea');
const render = (selection = file) => act(async () => root.render(
  <StrictMode>
    <CodePreviewPanel workspacePath="/project" selectedPath={selection.path} selectedGitFile={selection} lang="en" />
  </StrictMode>,
));

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mock.mockReset().mockImplementation(async key => key === 'read_text_file' ? { content: 'current' } : 'old');
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it('retains the same comparison across a workspace refresh but never after an error or a switch to staged', async () => {
  await render();
  const first = editor()!;
  first.focus();
  expect(first.value).toBe('current');
  let finish!: (text: string) => void;
  mock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await refresh();
  expect(editor()).toBe(first);
  expect(container.querySelector('[role="status"]')).toBeTruthy();
  expect(document.activeElement).toBe(first);
  await act(async () => finish('old'));
  expect(editor()).toBe(first);
  expect(document.activeElement).toBe(first);
  mock.mockRejectedValueOnce('access denied');
  await refresh();
  expect(editor()).toBeNull();
  const alert = container.querySelector('[role=alert]');
  expect(alert?.textContent).toContain('access denied');
  await act(async () => alert!.querySelector('button')!.click());
  expect(editor()?.value).toBe('current');
  mock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await render(staged);
  expect(editor()).toBeNull();
  await act(async () => finish('previous'));
  expect(editor()?.value).toBe('old');
});

it('uses the preview byte limit for both the commit and the staged version', async () => {
  await render(staged);
  expect(mock).toHaveBeenCalledWith('snapshot_file_content',
    { workspacePath: '/project', sha: 'HEAD', path: 'index.ts', maxBytes: 300_000 });
  expect(mock).toHaveBeenCalledWith('snapshot_index_file_content',
    { workspacePath: '/project', path: 'index.ts', maxBytes: 300_000 });
  expect(mock).toHaveBeenCalledTimes(2);
});

it.each([
  ['oversized text on an older host', (): string => '文'.repeat(100_001), /300,000/],
  ['binary placeholder on an older host', (): string => '[binary file: 8 bytes, content omitted]', /binary/i],
  ['binary data', (): never => { throw new Error('SNAPSHOT_BINARY_FILE'); }, /binary/i],
  ['oversized blob', (): never => { throw new Error('SNAPSHOT_FILE_TOO_LARGE'); }, /300,000/],
] as const)('does not present %s as an ordinary diff', async (_, load, expected) => {
  mock.mockImplementation(async command => command === 'snapshot_index_file_content' ? load() : 'old');
  await render(staged);
  expect(editor()).toBeNull();
  const alert = container.querySelector('[role=alert]')?.textContent;
  expect(alert).toMatch(expected);
  expect(alert).not.toContain('SNAPSHOT_');
});
