import { describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

import { invoke } from '@tauri-apps/api/core';
import { waitForAllProjectStateSaves } from '../utils/projectStorage';
import { loadPluginUi, parsePluginUiState, queueSavePluginUi } from './pluginUiStorage';

it('reads plugin layout after pending writes, and includes those writes in the exit flush', async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const calls: string[] = [];
  vi.mocked(invoke).mockImplementation(async (cmd) => {
    if (cmd === 'save_project_meta') {
      await pending;
      calls.push('saved');
    }
    if (cmd === 'load_project_meta') calls.push('read');
    return null;
  });
  const write = queueSavePluginUi('/ws', { chrome: {} });
  const read = loadPluginUi('/ws');
  const exit = waitForAllProjectStateSaves().then(() => calls.push('exit'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(calls).toEqual([]);
  release();
  await Promise.all([write, read, exit]);
  expect(calls[0]).toBe('saved');
  expect(calls).toEqual(expect.arrayContaining(['exit', 'read']));
});

describe('parsePluginUiState', () => {
  it('returns empty chrome for garbage input', () => {
    expect(parsePluginUiState(null)).toEqual({ chrome: {} });
    expect(parsePluginUiState('nope')).toEqual({ chrome: {} });
    expect(parsePluginUiState({ chrome: [] })).toEqual({ chrome: {} });
  });

  it('keeps finite geometry and drops path-shaped ids', () => {
    const parsed = parsePluginUiState({
      chrome: {
        ticker: { enabled: false, x: 12, y: 40, width: 320, height: 180, sizeSource: 'user' },
        'a/b': { enabled: true, x: 1, y: 1 },
        broken: { enabled: true, x: 'nope', width: 999 },
      },
    });
    expect(parsed.chrome.ticker).toEqual({
      enabled: false,
      visible: false,
      x: 12,
      y: 40,
      width: 320,
      height: 180,
      sizeSource: 'user',
    });
    expect(parsed.chrome['a/b']).toBeUndefined();
    expect(parsed.chrome.broken).toEqual({
      enabled: true,
      visible: true,
      x: undefined,
      y: undefined,
      width: 999,
      height: undefined,
      sizeSource: undefined,
    });
  });

  it('copies enabled onto visible when the field is missing (legacy chrome)', () => {
    const parsed = parsePluginUiState({
      chrome: {
        shown: { enabled: true, x: 1, y: 2 },
        hidden: { enabled: false },
        explicit: { enabled: true, visible: false },
      },
    });
    expect(parsed.chrome.shown.visible).toBe(true);
    expect(parsed.chrome.hidden.visible).toBe(false);
    expect(parsed.chrome.explicit).toMatchObject({ enabled: true, visible: false });
  });

  it('keeps explicit placement and leaves legacy chrome undocked', () => {
    const parsed = parsePluginUiState({
      chrome: {
        board: { enabled: true, visible: true, placement: 'right' },
        ticker: { enabled: true, x: 1, y: 2 },
      },
    });
    expect(parsed.chrome.board.placement).toBe('right');
    expect(parsed.chrome.ticker.placement).toBeUndefined();
  });
});
