import { describe, expect, it, vi } from 'vitest';

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

import { warmupLspForWorkspace, stopWorkspaceLsp } from './lspWarmup';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function warmupReply(command: string) {
  if (command === 'list_workspace_files') {
    return { entries: [{ path: 'src/a.ts', isDir: false }] };
  }
  if (command === 'read_text_file') return { content: 'export const a = 1;' };
  return {};
}

describe('warmupLspForWorkspace', () => {
  it.each([
    'list_workspace_files', 'lsp_start_server', 'read_text_file', 'lsp_batch_symbols',
  ])('does not issue stale calls after a workspace closes during %s', async (blocked) => {
    const entered = deferred();
    const release = deferred();
    invokeMock.mockReset().mockImplementation(async (command: string) => {
      if (command === blocked) {
        entered.resolve();
        await release.promise;
      }
      return warmupReply(command);
    });
    const warming = warmupLspForWorkspace('C:/closing');
    await entered.promise;
    await stopWorkspaceLsp('C:/closing');
    invokeMock.mockClear();
    release.resolve();
    await warming;
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('delays a reopened workspace until the previous stop finishes, leaving others independent', async () => {
    const stopping = deferred();
    const release = deferred();
    invokeMock.mockReset().mockImplementation(async (command: string) => {
      if (command === 'lsp_stop_server') {
        stopping.resolve();
        await release.promise;
      }
      return warmupReply(command);
    });
    const closing = stopWorkspaceLsp('C:/reopen');
    await stopping.promise;
    const reopened = warmupLspForWorkspace('C:/reopen');
    await warmupLspForWorkspace('C:/other');
    const starts = () => invokeMock.mock.calls
      .filter(([method]) => method === 'lsp_start_server')
      .map(([, args]) => args.workspacePath);
    const before = starts();
    release.resolve();
    await Promise.all([closing, reopened]);
    expect(before).toEqual(['C:/other']);
    expect(starts()).toEqual(['C:/other', 'C:/reopen']);
  });

  it('does not let a cancelled scan remove the replacement warmup', async () => {
    const first = deferred();
    const second = deferred();
    let lists = 0;
    invokeMock.mockReset().mockImplementation(async (command: string) => {
      if (command === 'list_workspace_files') await (++lists === 1 ? first : second).promise;
      return warmupReply(command);
    });
    const stale = warmupLspForWorkspace('C:/replace');
    await stopWorkspaceLsp('C:/replace');
    const fresh = warmupLspForWorkspace('C:/replace');
    first.resolve();
    await stale;
    const duplicate = warmupLspForWorkspace('C:/replace');
    second.resolve();
    await Promise.all([fresh, duplicate]);
    expect(lists).toBe(2);
    expect(invokeMock.mock.calls.filter(([method]) => method === 'lsp_start_server')).toHaveLength(1);
  });

  it('uses scoped symbols without opening or closing an editor document', async () => {
    invokeMock.mockReset().mockImplementation(async (command: string) => warmupReply(command));

    await warmupLspForWorkspace('C:/proj');

    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual([
      'list_workspace_files', 'lsp_start_server', 'read_text_file', 'lsp_batch_symbols',
    ]);
    expect(invokeMock).toHaveBeenCalledWith('lsp_batch_symbols', {
      workspacePath: 'C:/proj',
      files: [{ path: 'src/a.ts', languageId: 'typescript', content: 'export const a = 1;' }],
    });
  });

  it.each([
    { truncatedByBytes: true }, { truncatedByRange: true }, { locationLine: 2 },
  ])('starts the language server but never indexes a partial document %o', async (partial) => {
    invokeMock.mockReset().mockImplementation(async (command: string) => (
      command === 'read_text_file' ? { content: 'partial', ...partial } : warmupReply(command)
    ));

    await warmupLspForWorkspace('C:/proj');

    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual([
      'list_workspace_files', 'lsp_start_server', 'read_text_file',
    ]);
  });

  it('skips disabled families during warmup', async () => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'list_workspace_files') {
        return {
          entries: [
            { path: 'src/a.ts', isDir: false },
            { path: 'src/lib.rs', isDir: false },
          ],
        };
      }
      return warmupReply(command);
    });

    await warmupLspForWorkspace('C:/proj', ['typescript']);

    const started = invokeMock.mock.calls
      .filter((call) => call[0] === 'lsp_start_server')
      .map((call) => (call[1] as { languageId?: string }).languageId);
    expect(started).toEqual(['rust']);
  });

  it('closes pooled connections and backend servers for the previous workspace', async () => {
    invokeMock.mockResolvedValue({});
    const { globalLspPool } = await import('../tools/workspaceProjectMapLsp');
    const handle = await globalLspPool.acquire('typescript', 'C:/proj');
    globalLspPool.release(handle);
    invokeMock.mockClear();

    await stopWorkspaceLsp('C:/proj');

    expect(invokeMock).toHaveBeenCalledWith(
      'lsp_stop_server',
      expect.objectContaining({ workspacePath: 'C:/proj', languageId: 'typescript' }),
    );
  });
});
