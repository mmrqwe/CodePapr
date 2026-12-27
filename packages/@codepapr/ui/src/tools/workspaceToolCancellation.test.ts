import { invoke } from '@tauri-apps/api/core';
import { EditHistory, ToolRegistry } from '@codepapr/core';
import { beforeEach, expect, it, vi } from 'vitest';
import { registerWorkspaceTools } from './workspaceTools';
import { createUiWorkspaceHost } from './workspaceHost';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const rpc = vi.mocked(invoke);
const registry = new ToolRegistry();
const history = new EditHistory();
registerWorkspaceTools(registry, '/tmp/ws', history);

const readResult = (content: string) => ({
  path: 'a.ts', content, bytes: content.length, truncatedByBytes: false, truncatedByRange: false,
});

beforeEach(() => {
  rpc.mockReset();
  history.clear();
});

it.each(['edit', 'write', 'patch'])('%s 读盘时被取消，不得再发出写请求', async (tool) => {
  const controller = new AbortController();
  rpc.mockImplementation(async (cmd) => {
    if (cmd === 'read_text_file') {
      controller.abort();
      return readResult('before');
    }
    return {};
  });
  const change = { relativePath: 'a.txt', search: 'before', replace: 'after', content: 'after' };
  await expect(registry.execute(tool, tool === 'patch' ? { patches: [change] } : change, {
    signal: controller.signal,
  })).rejects.toThrow();
  expect(rpc).not.toHaveBeenCalledWith('write_text_file', expect.anything());
});

it('写前备份被截断时，不能记录不完整的撤销内容', async () => {
  rpc.mockImplementation(async (cmd) =>
    cmd === 'read_text_file' ? { ...readResult('part'), truncatedByBytes: true } : {});
  await expect(registry.execute('write', { relativePath: 'a.txt', content: 'after' })).rejects.toThrow(/20MB/);
  expect(rpc).not.toHaveBeenCalledWith('write_text_file', expect.anything());
});

it.each(['cancel', 'changed', 'partial', 'normal', 'ignored', 'clipped', 'redirected'])('格式化写回时确认文件和任务状态 %s', async (mode) => {
  const controller = new AbortController();
  let reads = 0;
  let written = false;
  rpc.mockImplementation(async (cmd) => {
    if (cmd === 'read_text_file') {
      reads++;
      if (written) {
        if (mode === 'clipped') return { ...readResult('y'), truncatedByBytes: true };
        if (mode === 'redirected') return { ...readResult('y'), path: 'b.ts' };
        return readResult(mode === 'ignored' ? 'x' : 'y');
      }
      if (reads === 3 && mode === 'cancel') controller.abort();
      if (reads === 3 && mode === 'partial') return { ...readResult('x'), truncatedByRange: true };
      return readResult(mode === 'changed' && reads >= 2 ? 'new user text' : 'x');
    }
    if (cmd === 'lsp_request_document') return { message: { result: [{
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      newText: 'y',
    }] } };
    if (cmd === 'write_text_file') {
      written = true;
      return { path: 'a.ts', bytes: 1 };
    }
    return {};
  });
  const result = await registry.execute('lsp_edit', { action: 'format', relativePaths: ['a.ts'] }, {
    signal: controller.signal,
  });
  expect(rpc).toHaveBeenCalledWith('lsp_request_document', expect.objectContaining({
    document: { path: 'a.ts', languageId: 'typescript', content: 'x' },
    method: 'textDocument/formatting',
  }));
  expect(rpc).not.toHaveBeenCalledWith('lsp_close_document', expect.anything());
  if (mode === 'normal') {
    expect(result).toMatchObject({ ok: true });
    expect(rpc).toHaveBeenCalledWith('write_text_file', expect.objectContaining({ content: 'y' }));
    expect(history.undo()).toEqual({ path: 'a.ts', content: 'x' });
  } else if (['ignored', 'clipped', 'redirected'].includes(mode)) {
    expect(result).toMatchObject({ ok: false, failedFiles: ['a.ts'], changedFiles: [] });
    expect(history.undoDepth).toBe(0);
  } else {
    expect(rpc).not.toHaveBeenCalledWith('write_text_file', expect.anything());
  }
});

it.each([
  ['utf-8', 9], ['utf-8-bom', 12], ['utf-16le', 10], ['utf-16be', 12],
])('已有原生写入回执和正确字节数时避免额外全量读盘 %s', async (encoding, bytes) => {
  const host = createUiWorkspaceHost({ workspacePath: '/tmp/ws', editHistory: history });
  rpc.mockImplementation(async cmd => cmd === 'read_text_file' ? readResult('x') : {
    path: 'a.ts', bytes, encoding, change: { kind: 'updated' },
  });
  await host.writeTextFile!({ relativePath: 'a.ts', content: '中🦊\r\n' });
  expect(rpc.mock.calls.map(([cmd]) => cmd)).toEqual(['read_text_file', 'write_text_file']);
  expect(history.undoDepth).toBe(1);
});

it('编码后字节数与原生回执不匹配时核对内容，不能登记未生效的编辑', async () => {
  const host = createUiWorkspaceHost({ workspacePath: '/tmp/ws', editHistory: history });
  rpc.mockImplementation(async cmd => cmd === 'read_text_file' ? readResult('x') : {
    path: 'a.ts', bytes: 1, encoding: 'utf-16le', change: { kind: 'updated' },
  });
  await expect(host.writeTextFile!({ relativePath: 'a.ts', content: 'y' })).rejects.toThrow(/验证/);
  expect(history.undoDepth).toBe(0);
});

it.each([true, false])('命令预检中取消时不得启动进程，background=%s', async (background) => {
  const controller = new AbortController();
  rpc.mockImplementation(async (cmd) => {
    if (cmd === 'classify_dangerous_command') controller.abort();
    return { verdict: 'allow' };
  });
  await expect(registry.execute('bash', { command: 'echo test', background }, {
    signal: controller.signal,
  })).rejects.toThrow();
  expect(rpc.mock.calls.map(([cmd]) => cmd)).toEqual(['classify_dangerous_command']);
});

it('前台命令完成后及时注销取消监听器', async () => {
  const controller = new AbortController();
  rpc.mockResolvedValue({ verdict: 'allow' });
  await registry.execute('bash', { command: 'echo test' }, { signal: controller.signal });
  controller.abort();
  expect(rpc).not.toHaveBeenCalledWith('cancel_running_command', expect.anything());
});

it.each([['grep', 'search_workspace_text'], ['glob', 'search_workspace_paths']])(
  '%s 取消时中止正在运行的目录遍历，保留工具原有的搜索范围',
  async (tool, command) => {
    const controller = new AbortController();
    rpc.mockImplementation(async (name) => {
      if (name === command) {
        controller.abort();
        throw new Error('SEARCH_CANCELLED');
      }
      return true;
    });
    await expect(registry.execute(tool, { query: 'needle' }, { signal: controller.signal }))
      .rejects.toThrow('SEARCH_CANCELLED');
    const args = rpc.mock.calls.find(([name]) => name === command)?.[1] as { cancelToken?: string };
    expect(args).toMatchObject({
      query: tool === 'glob' ? '^needle$' : 'needle', cancelToken: expect.any(String),
    });
    expect(args).not.toHaveProperty('filesOnly');
    expect(rpc).toHaveBeenCalledWith('cancel_running_command', { token: args.cancelToken });
  },
);
