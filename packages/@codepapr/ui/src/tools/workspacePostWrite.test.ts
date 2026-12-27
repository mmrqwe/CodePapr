import { invoke } from '@tauri-apps/api/core';
import { EditHistory, ToolRegistry } from '@codepapr/core';
import { expect, it, vi } from 'vitest';
import { registerWorkspaceTools } from './workspaceTools';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

it.each(['write', 'edit', 'patch'])('%s publishes history before diagnostics and can stop waiting after commit', async tool => {
  const files = new Map(Array.from({ length: tool === 'patch' ? 6 : 1 }, (_, i) => [i + '.ts', 'old'] as [string, string]));
  const history = new EditHistory();
  const registry = new ToolRegistry();
  const changed = vi.fn();
  registerWorkspaceTools(registry, '/project', history, changed);
  const started = gate();
  const held = gate();
  const controller = new AbortController();
  let checks = 0;
  vi.mocked(invoke).mockReset().mockImplementation(async (method, raw) => {
    const args = raw as { relativePath: string; content: string };
    const path = args.relativePath;
    if (method === 'read_text_file') return { path, content: files.get(path), bytes: 3 };
    if (method === 'write_text_file') {
      files.set(path, args.content);
      return { path, bytes: 3 };
    }
    if (method === 'lsp_workspace_diagnostics') {
      checks++;
      started.release();
      await held.promise;
      return { diagnostics: [] };
    }
    return {};
  });
  const patch = (relativePath: string) => ({ relativePath, search: 'old', replace: 'new' });
  const args = tool === 'write' ? { relativePath: '0.ts', content: 'new' }
    : tool === 'edit' ? patch('0.ts') : { patches: [...files.keys()].map(patch) };
  const pending = registry.execute(tool, args, { signal: controller.signal });
  try {
    await Promise.race([started.promise, pending]);
    expect(checks).toBeGreaterThan(0);
    expect([...files.values()]).toEqual(Array(files.size).fill('new'));
    expect(history.undoDepth).toBe(files.size);
    expect(changed.mock.calls).toEqual([[[...files.keys()]]]);
    const inFlight = checks;
    let settled = false;
    void pending.then(() => { settled = true; }, () => undefined);
    controller.abort();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(settled).toBe(true);
    expect(checks).toBe(inFlight);
    if (tool === 'patch') expect(checks).toBeLessThan(files.size);
    expect((await pending as { notes: string[] }).notes.join(' ')).toMatch(/取消|跳过/);
  } finally {
    held.release();
    await pending;
  }
  expect(history.undoDepth).toBe(files.size);
  expect(changed).toHaveBeenCalledOnce();
});
