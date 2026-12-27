// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { UIMessage, UIToolInvocation } from '../../store/agentStore';
import { applyToolStreamEvent, finalizeCancelledToolInvocations } from '../../store/internals/messageMutators';
import { ToolInvocationsPanel } from './ToolInvocationsPanel';

vi.mock('../../store/agentStore', () => ({
  useAgentStore: (select: (state: unknown) => unknown) => select({ settings: { chatBordersEnabled: true } }),
}));

const message: UIMessage = { id: 'message', role: 'assistant', content: '', timestamp: 1 };
const tool: UIToolInvocation = { id: 'call', name: 'read', arguments: {}, status: 'success' };
let root: Root;
let container: HTMLDivElement;
const openPath = vi.fn();
const render = (msg: UIMessage) => act(async () => {
  root.render(<ToolInvocationsPanel msg={msg} lang="en" onOpenWorkspacePath={openPath} />);
});
const toggle = () => act(async () => container.querySelector('button')!.click());
const panelState = () => container.firstElementChild?.getAttribute('data-tool-panel-state');

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  openPath.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('keeps manual expansion choices through progress and shows cancellation without reopening', async () => {
  const started = applyToolStreamEvent(message, {
    type: 'tool-call-start', toolName: 'bash', toolCallId: 'step', arguments: { command: 'npm test' },
  });
  await render(started);
  expect(panelState()).toBe('open');
  await toggle();
  const progress = applyToolStreamEvent(started, {
    type: 'tool-call-progress', toolName: 'bash', toolCallId: 'step', arguments: { command: 'npm test' },
    output: 'PASS fixture.ts', statusText: 'Testing',
  });
  await render(progress);
  expect(panelState()).toBe('closed');
  const ended = finalizeCancelledToolInvocations(progress);
  await render(ended);
  expect(container.textContent).toContain('Cancelled');
  await toggle();
  await render({ ...ended, toolInvocations: [...ended.toolInvocations!] });
  expect(panelState()).toBe('open');
  expect(container.textContent).toContain('PASS fixture.ts');
});

it('marks a failure in a collapsed batch even if the first command succeeded', async () => {
  await render({ ...message, toolInvocations: [tool, { ...tool, id: 'broken', status: 'error', error: 'Denied' }] });
  expect(container.textContent).toContain('Failed');
  await toggle();
  expect(container.textContent).toContain('Denied');
});

it('does not reparse completed changes on every streamed progress event from a different tool', async () => {
  const output = '{"path":"stable.txt","change":{"kind":"created","added":1,"deleted":0}}';
  const write = { ...tool, name: 'write', arguments: { path: 'stable.txt', content: 'preview' }, output };
  const parse = vi.spyOn(JSON, 'parse');
  let active = applyToolStreamEvent({ ...message, toolInvocations: [write] }, {
    type: 'tool-call-start', toolName: 'bash', toolCallId: 'stream', arguments: { command: 'npm test' },
  });
  await render(active);
  const card = [...container.querySelectorAll('button')].find(button => button.textContent?.includes('+1'))!;
  await act(async () => card.click());
  for (let i = 0; i < 5; i++) {
    active = applyToolStreamEvent(active, {
      type: 'tool-call-progress', toolName: 'bash', toolCallId: 'stream', arguments: { command: 'npm test' },
      output: 'PASS ' + i, statusText: 'Testing',
    });
    await render(active);
  }
  expect(container.textContent).toContain('PASS 4');
  expect(container.textContent).toContain('+preview');
  expect(parse.mock.calls.filter(([value]) => value === output)).toHaveLength(1);
});

it('uses file identity when three patches are committed as two files, in differing order', async () => {
  const started = applyToolStreamEvent(message, {
    type: 'tool-call-start', toolCallId: 'p', toolName: 'patch',
    arguments: { patches: [
      { relativePath: 'src/a.ts', search: 'first', replace: 'intermediate' },
      { path: './src/a.ts#L2', search: 'intermediate', replace: 'final' },
      { path: 'src/b.ts:4', search: 'second', replace: 'last' },
    ] },
  });
  const ended = applyToolStreamEvent(started, {
    type: 'tool-call-end', toolCallId: 'p', toolName: 'patch', success: true,
    output: JSON.stringify({
      totalPatches: 3, files: [
        { path: 'src/b.ts', change: { added: 1, deleted: 1 } },
        { path: 'src/a.ts', change: { added: 1, deleted: 1 } },
      ],
    }),
  });
  await render(ended);
  await toggle();
  const buttons = [...container.querySelectorAll('button')];
  const buttonFor = (path: string) => buttons.find(button => button.textContent?.includes(path))!;
  const a = buttonFor('src/a.ts');
  const b = buttonFor('src/b.ts');
  await act(async () => { a.click(); b.click(); });
  expect(a.parentElement?.textContent).toContain('+intermediate');
  expect(a.parentElement?.textContent).toContain('+final');
  expect(b.parentElement?.textContent).toContain('+last');
  expect(b.parentElement?.textContent).not.toContain('intermediate');
});

it('does not parse unrelated raw tool output as a diff and preserves long path targets', async () => {
  const output = JSON.stringify({ result: 'fixture trace' });
  const path = 'folder/'.repeat(16) + 'source.ts';
  const parse = vi.spyOn(JSON, 'parse');
  await render({ ...message, toolInvocations: [{ ...tool, name: 'workspace_read_file', arguments: { file_path: path }, output }] });
  await toggle();
  expect(parse.mock.calls.some(([text]) => text === output)).toBe(false);
  const link = [...container.querySelectorAll('button')].find(button => button.textContent === path);
  expect(link).toBeTruthy();
  await act(async () => link!.click());
  expect(openPath).toHaveBeenCalledWith(path);
});

it('bounds the rendered rows and labels a whole-file overwrite as final content', async () => {
  const content = 'line\n'.repeat(1200);
  await render({ ...message, toolInvocations: [{
    ...tool, name: 'write', arguments: { path: 'full.txt', content },
    output: '{"path":"full.txt","change":{"kind":"updated","added":3,"deleted":4}}',
  }] });
  await toggle();
  const card = [...container.querySelectorAll('button')].find(button => button.textContent?.includes('full.txt') && button.textContent?.includes('+3'))!;
  await act(async () => card.click());
  expect(container.querySelectorAll('div').length).toBeLessThan(400);
  expect(container.textContent).toContain('File after write');
  expect(container.textContent).toContain('Preview truncated');
  expect(container.textContent).not.toContain('+line');
});

it('shows the raw result for malformed historical patch data instead of crashing the conversation', async () => {
  await render({ ...message, toolInvocations: [{
    ...tool, name: 'patch', arguments: { patches: [null] }, output: '{"files":[{"path":"fixture.txt"}],"notes":["review"]}',
  }] });
  await toggle();
  expect(container.textContent).toContain('review');
});

it('distinguishes literal search from regex and avoids rendering arbitrary MCP arguments in the summary', async () => {
  await render({ ...message, toolInvocations: [
    { ...tool, name: 'grep', arguments: { query: 'a.b' } },
    { ...tool, id: 're', name: 'grep', arguments: { query: 'a.b', isRegexp: true } },
    { ...tool, id: 'mcp', name: 'mcp__fixture__search', arguments: { authorization: 'fixture-private' } },
  ] });
  await toggle();
  expect(container.textContent).toContain('Search "a.b"');
  expect(container.textContent).toContain('Regex search "a.b"');
  expect(container.textContent).not.toContain('fixture-private');
});
