import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  clearLanguageIntelligenceWorkspace,
  getCachedLanguageIntelligence,
  scheduleLanguageIntelligenceRefresh,
} from './languageIntelligence';

const workspacePath = '/fixture/refresh';
const path = 'greeting.py';
const cached = () => getCachedLanguageIntelligence(workspacePath, path);
const invoke = vi.fn();
const refresh = async () => {
  scheduleLanguageIntelligenceRefresh({ invoke, workspacePath, paths: [path], force: true });
  await vi.advanceTimersByTimeAsync(1);
};

function paused() {
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  return { release, gate };
}

beforeEach(() => {
  vi.useFakeTimers();
  invoke.mockReset();
});

afterEach(() => {
  clearLanguageIntelligenceWorkspace(workspacePath);
  vi.useRealTimers();
});

it.each(['lsp_request', 'lsp_get_diagnostics'])('discards a late %s result after closing and reopening a project', async delayed => {
  const { release, gate } = paused();
  let first = true;
  invoke.mockImplementation(async command => {
    const stale = first;
    if (command === delayed && first) await gate;
    if (command === 'read_text_file') return { content: 'print("fixture")' };
    if (command === 'lsp_open_document') return { message: { diagnostics: [] } };
    if (command === 'lsp_get_diagnostics') return { diagnostics: {
      ['file://' + workspacePath + '/' + path]: { diagnostics: [{ message: stale ? 'old' : 'new' }] },
    } };
    return { message: { result: stale ? [{}] : [{}, {}] } };
  });
  await refresh();
  await vi.advanceTimersByTimeAsync(404);
  expect(invoke.mock.calls.some(([command]) => command === delayed)).toBe(true);
  clearLanguageIntelligenceWorkspace(workspacePath);
  first = false;
  await refresh();
  expect(cached()).toMatchObject({ symbolCount: 2, diagnostics: 0 });
  release();
  await vi.advanceTimersByTimeAsync(4);
  expect(cached()).toMatchObject({ symbolCount: 2, diagnostics: 0 });
});

it('a poll for a superseded file version cannot overwrite a forced refresh', async () => {
  const { release, gate } = paused();
  invoke.mockImplementation(async command => {
    if (command === 'read_text_file') return { content: 'print("fixture")' };
    if (command === 'lsp_open_document') return { message: { diagnostics: [] } };
    if (command === 'lsp_get_diagnostics') {
      await gate;
      return { diagnostics: { ['file://' + workspacePath + '/' + path]: { diagnostics: [{ message: 'old' }] } } };
    }
    return { message: { result: [] } };
  });
  await refresh();
  await vi.advanceTimersByTimeAsync(404);
  await refresh();
  expect(cached()?.diagnostics).toBe(0);
  release();
  await vi.advanceTimersByTimeAsync(4);
  expect(cached()?.diagnostics).toBe(0);
});

it('opens a newly selected file even if the server already reported workspace diagnostics for it', async () => {
  const other = 'consumer.py';
  const otherUri = 'file://' + workspacePath + '/' + other;
  const { release, gate } = paused();
  invoke.mockImplementation(async (command, args) => {
    if (command === 'read_text_file') return { content: 'print("fixture")' };
    if (command === 'lsp_open_document') return {
      message: { diagnostics: [], workspaceDiagnostics: args.relativePath === path
        ? [{ uri: otherUri, diagnostics: [{ message: 'old' }] }] : [] },
    };
    if (command === 'lsp_get_diagnostics') {
      await gate;
      return { diagnostics: { [otherUri]: { diagnostics: [{ message: 'stale' }] } } };
    }
    return { message: { result: [{ name: 'fn' }] } };
  });
  await refresh();
  await vi.advanceTimersByTimeAsync(405);
  expect(getCachedLanguageIntelligence(workspacePath, other)?.diagnostics).toBe(1);
  scheduleLanguageIntelligenceRefresh({ invoke, workspacePath, paths: [other] });
  await vi.advanceTimersByTimeAsync(2);
  expect(invoke.mock.calls.filter(([command]) => command === 'lsp_open_document')
    .map(([, args]) => args.relativePath)).toEqual([path, other]);
  release();
  await vi.advanceTimersByTimeAsync(3);
  expect(getCachedLanguageIntelligence(workspacePath, other)).toMatchObject({ symbolCount: 1, diagnostics: 0 });
});

it.each([{ truncatedByBytes: true }, { truncatedByRange: true }, { locationLine: 7 }])(
  'never replaces an LSP document with a partial read %o', async partial => {
    invoke.mockImplementation(async command => command === 'read_text_file'
      ? { content: 'partial', ...partial } : { message: {} });
    await refresh();
    expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(['read_text_file']);
    expect(cached()?.status).toBe('unavailable');
  },
);
