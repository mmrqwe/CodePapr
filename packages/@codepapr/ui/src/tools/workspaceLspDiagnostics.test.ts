import { invoke } from '@tauri-apps/api/core';
import { ToolRegistry } from '@codepapr/core';
import { beforeEach, expect, it, vi } from 'vitest';
import { createWorkspaceToolContext } from './workspaceToolContext';
import { registerWorkspaceTools } from './workspaceTools';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const rpc = vi.mocked(invoke);
const workspacePath = 'C:/proj';
const document = { languageId: 'typescript', path: 'src/a.ts', content: 'let a = 0;' };
const registry = new ToolRegistry();
registerWorkspaceTools(registry, workspacePath);
const { lspDiagnosticsHook } = createWorkspaceToolContext({ registry, workspacePath, options: {} });

beforeEach(() => { rpc.mockReset(); });

it('reports both files with the same basename without enumerating installed languages', async () => {
  const summary = {
    totalIssues: 2, totalFiles: 2,
    files: ['a/index.ts', 'b/index.ts'].map(file => ({ file, count: 1, topIssues: ['error'] })),
  };
  rpc.mockResolvedValue(summary);
  expect(await registry.execute('diagnostics', {})).toBe(JSON.stringify(summary));
  expect(rpc.mock.calls).toEqual([['lsp_workspace_diagnostics', { workspacePath }]]);
});

it('diagnoses a complete file in one scoped operation', async () => {
  const result = { relativePath: document.path, totalCount: 0, diagnostics: [] };
  rpc.mockResolvedValueOnce({ ...document, bytes: 10 }).mockResolvedValueOnce(result);
  expect(await registry.execute('diagnostics', { relativePath: document.path })).toBe(JSON.stringify(result));
  expect(rpc).toHaveBeenLastCalledWith('lsp_workspace_diagnostics', { workspacePath, document });
});

it('does not send a clipped source to an analyzer', async () => {
  rpc.mockResolvedValue({ ...document, truncatedByBytes: true });
  await expect(registry.execute('diagnostics', { relativePath: document.path })).rejects.toThrow(/完整|上限|截断/);
  expect(rpc).toHaveBeenCalledTimes(1);
});

it('does not report a partial outline when language navigation falls back to the source', async () => {
  rpc.mockResolvedValue({ ...document, truncatedByRange: true });
  await expect(registry.execute('lsp', {
    action: 'documentSymbol', relativePath: document.path,
  })).rejects.toThrow(/截断/);
  expect(rpc.mock.calls.every(([command]) => command === 'read_text_file')).toBe(true);
});

it('distinguishes absent and failed diagnoses from a server-confirmed empty list after edits', async () => {
  const run = () => lspDiagnosticsHook(document.path, document.content);
  rpc.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValueOnce({ diagnostics: [] }).mockResolvedValueOnce({ diagnostics: [{ message: 'error' }] });
  expect((await run()).note).toContain('跳过');
  expect((await run()).note).toContain('跳过');
  expect((await run()).note).toContain('通过');
  expect((await run()).diagnostics).toEqual([{ message: 'error' }]);
  expect(rpc.mock.calls).toEqual(Array(4).fill(['lsp_workspace_diagnostics', { workspacePath, document }]));
});
