// @vitest-environment jsdom

import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('./monacoPreviewActions', () => ({}));

const { invokeMock, monacoPropsSpy, listenMock, emitManagedLspStatus, resetManagedLspListener } = vi.hoisted(
  () => {
    let managedLspHandler: ((event: { payload: unknown }) => void) | null = null;

    return {
      invokeMock: vi.fn(),
      monacoPropsSpy: vi.fn(),
      listenMock: vi.fn(async (eventName: string, handler: (event: { payload: unknown }) => void) => {
        if (eventName === 'codepapr://lsp-managed-status') {
          managedLspHandler = handler;
        }
        return () => {
          managedLspHandler = null;
        };
      }),
      emitManagedLspStatus: (payload: unknown) => {
        managedLspHandler?.({ payload });
      },
      resetManagedLspListener: () => {
        managedLspHandler = null;
      },
    };
  }
);

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
  convertFileSrc: (path: string) => 'asset://localhost' + path,
}));
vi.mock('@tauri-apps/api/path', () => ({ join: async (...parts: string[]) => parts.join('/') }));

vi.mock('@tauri-apps/api/event', () => ({
  listen: listenMock,
}));

vi.mock('./MonacoDiffEditor', async () => {
  const React = await import('react');
  return {
    MonacoDiffEditor: (props: { modifiedValue: string }) => React.createElement('div',
      { 'data-testid': 'monaco-diff-editor' }, props.modifiedValue),
  };
});

vi.mock('./MonacoTextEditor', async () => {
  const React = await import('react');
  return {
    MonacoTextEditor: (props: {
      value?: string;
      language?: string;
      onDiagnosticsChange?: (summary: {
        total: number;
        errors: number;
        warnings: number;
        infos: number;
        hints: number;
        items: Array<unknown>;
      }) => void;
    }) => {
      React.useEffect(() => {
        monacoPropsSpy(props);
        props.onDiagnosticsChange?.({
          total: 0,
          errors: 0,
          warnings: 0,
          infos: 0,
          hints: 0,
          items: [],
        });
      }, [props]);

      return React.createElement(
        'div',
        { 'data-testid': 'monaco-text-editor' },
        props.language ?? 'plaintext'
      );
    },
  };
});

import { normalizeSettings, useAgentStore } from '../store/agentStore';
import {
  clearLanguageIntelligenceWorkspace,
  scheduleLanguageIntelligenceRefresh,
} from '../utils/languageIntelligence';
import { CodePreviewPanel } from './CodePreviewPanel';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

interface ReadFileResult {
  path: string;
  content: string;
  bytes: number;
}

async function flushEffects(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function createDeferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<T>((innerResolve, innerReject) => {
    resolve = innerResolve;
    reject = innerReject;
  });

  return { promise, resolve, reject };
}

describe('CodePreviewPanel', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    invokeMock.mockReset();
    monacoPropsSpy.mockReset();
    listenMock.mockClear();
    resetManagedLspListener();
    clearLanguageIntelligenceWorkspace('/workspace');
    useAgentStore.setState((state) => ({
      ...state,
      settings: normalizeSettings(),
      projectDiagnosticsReport: null,
    }));

    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'read_text_file') {
        const relativePath = String(args?.relativePath ?? '');
        if (relativePath === 'scripts/example.py') {
          return {
            path: relativePath,
            content: 'def run():\n    return 1\n',
            bytes: 0,
          };
        }
      }

      if (command === 'lsp_open_document') {
        return {
          message: {
            opened: true,
            diagnostics: [],
            server: {
              languageId: 'python',
              serverFamily: 'python',
              running: true,
              command: 'pyright-langserver --stdio',
              toolOrigin: 'external',
              toolSource: 'path',
              toolLabel: 'pyright-langserver',
              managedCachePath: null,
              pid: 1234,
              openDocuments: 1,
              stderrTail: [],
            },
          },
        };
      }

      if (command === 'lsp_request') {
        const method = String(args?.method ?? '');
        if (method === 'textDocument/documentSymbol') {
          return {
            message: {
              result: [
                {
                  name: 'run',
                  detail: 'function',
                  selectionRange: {
                    start: { line: 0, character: 4 },
                    end: { line: 0, character: 7 },
                  },
                },
              ],
            },
          };
        }

        if (method === 'textDocument/hover') {
          return { message: { result: null } };
        }

        if (method === 'textDocument/definition') {
          return { message: { result: [] } };
        }
      }

      if (command === 'lsp_close_document') {
        return true;
      }

      throw new Error(`Unexpected command: ${command}`);
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    clearLanguageIntelligenceWorkspace('/workspace');
    clearLanguageIntelligenceWorkspace('C:/proj');
  });

  it.each([
    ['src/main.ts', '[data-testid="monaco-text-editor"]'],
    ['logo.png', 'img'],
    ['src/removed.ts', '[data-testid="monaco-diff-editor"]'],
  ])('opens and reopens %s without fetching the monorepo manifests', async (path, selector) => {
    const workspaces = Array.from({ length: 500 }, (_, i) => 'packages/lib-' + i);
    let manifests = 0;
    invokeMock.mockImplementation(async (cmd, args) => {
      if (cmd === 'snapshot_file_content') return 'const removed = true;';
      if (cmd !== 'read_text_file') return;
      const file = args.relativePath;
      if (file.endsWith('package.json')) {
        manifests++;
        return { content: JSON.stringify(file === 'package.json' ? { workspaces } : { name: file }) };
      }
      return { content: 'const value = 1;' };
    });
    for (const key of ['open', 'reopen']) {
      await act(async () => root.render(
        <StrictMode>
          <CodePreviewPanel key={key} workspacePath="/workspace" selectedPath={path} lang="en"
            selectedGitFile={path === 'src/removed.ts' ? { path, mode: 'unstaged', indexStatus: '', worktreeStatus: 'D' } : null} />
        </StrictMode>,
      ));
      expect(container.querySelector(selector)).not.toBeNull();
    }
    expect(manifests).toBe(0);
  });

  it('can still preview a package manifest explicitly, without opening its child workspaces', async () => {
    const content = JSON.stringify({ workspaces: ['packages/core'] });
    invokeMock.mockResolvedValue({ content });
    await act(async () => root.render(
      <CodePreviewPanel workspacePath="/workspace" selectedPath="package.json" selectedGitFile={null} lang="en" />,
    ));
    expect(monacoPropsSpy).toHaveBeenCalledWith(expect.objectContaining({ value: content, modelPath: 'package.json' }));
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'read_text_file').map(([, args]) => args.relativePath))
      .toEqual(['package.json']);
  });

  it('uses cached language intelligence without opening LSP from the selected-file click path', async () => {
    scheduleLanguageIntelligenceRefresh({
      invoke: invokeMock,
      workspacePath: '/workspace',
      paths: ['scripts/example.py'],
      force: true,
    });

    for (let index = 0; index < 5; index += 1) {
      await flushEffects();
    }

    expect(
      invokeMock.mock.calls.some(
        ([command, args]) => command === 'lsp_open_document' && args?.relativePath === 'scripts/example.py'
      )
    ).toBe(true);
    invokeMock.mockClear();

    await act(async () => {
      root.render(
        <CodePreviewPanel
          workspacePath="/workspace"
          selectedPath="scripts/example.py"
          selectedGitFile={null}
          selectedLocation={null}
          lang="en"
        />
      );
    });

    for (let index = 0; index < 5; index += 1) {
      await flushEffects();
    }

    expect(invokeMock.mock.calls.some(([command]) => command === 'lsp_open_document')).toBe(false);
    expect(
      invokeMock.mock.calls.some(
        ([command, args]) => command === 'lsp_request' && args && args.method === 'textDocument/documentSymbol'
      )
    ).toBe(false);
    expect(container.textContent).not.toContain('Outline');
    expect(container.textContent).not.toContain('Connected (0)');
    expect(container.textContent).not.toContain('scripts/example.py');

    const observedMonacoProps = monacoPropsSpy.mock.calls.map((call) => call[0] as {
      excludedDiagnosticMarkerOwners?: string[];
    });
    expect(
      observedMonacoProps.some(
        (props) => JSON.stringify(props.excludedDiagnosticMarkerOwners) === JSON.stringify(['codepapr-lsp'])
      )
    ).toBe(true);
  });

  it('prewarms visible file content without running LSP from the preview layer', async () => {
    await act(async () => {
      root.render(
        <CodePreviewPanel
          workspacePath="/workspace"
          selectedPath={null}
          selectedGitFile={null}
          selectedLocation={null}
          lang="en"
          prewarmPaths={['scripts/example.py']}
        />
      );
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 180));
    });

    expect(
      invokeMock.mock.calls.some(
        ([command, args]) =>
          command === 'read_text_file' && args && args.relativePath === 'scripts/example.py'
      )
    ).toBe(true);
    expect(
      invokeMock.mock.calls.some(
        ([command, args]) =>
          command === 'lsp_open_document' && args && args.relativePath === 'scripts/example.py'
      )
    ).toBe(false);
  });

  it('shows a truncation warning when the file exceeds the preview size limit', async () => {
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'read_text_file') {
        const relativePath = String(args?.relativePath ?? '');
        if (relativePath === 'scripts/example.py') {
          return {
            path: relativePath,
            content: 'def run():\n    return 1\n',
            bytes: 300001,
            truncatedByBytes: true,
          };
        }
        return { path: relativePath, content: '', bytes: 0, truncatedByBytes: false };
      }
      if (command === 'lsp_open_document') return undefined;
      if (command === 'lsp_close_document') return undefined;
      return undefined;
    });

    await act(async () => {
      root.render(
        <CodePreviewPanel
          workspacePath="/workspace"
          selectedPath="scripts/example.py"
          selectedGitFile={null}
          selectedLocation={null}
          lang="en"
        />
      );
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain('exceeds the preview size limit');
  });

  it('loads a searched line past the preview limit without polluting the file head or LSP', async () => {
    const path = 'scripts/example.py';
    const firstWindow = createDeferred<{ content: string; startLine: number; truncatedByRange: boolean }>();
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (command, args) => {
      if (command !== 'read_text_file' || args?.relativePath !== path) return base(command, args);
      if (args.aroundLine === 9000) return firstWindow.promise;
      if (args.aroundLine === 12000) return {
        content: 'earlier\r\n🚀target\rlater', startLine: 11999, truncatedByRange: true, locationLine: 12000,
      };
      return { content: 'head\npartial', truncatedByBytes: true, startLine: 1 };
    });
    const select = (line?: number) => act(async () => root.render(
      <CodePreviewPanel workspacePath="/workspace" selectedPath={path} selectedGitFile={null} lang="en"
        selectedLocation={line ? { path, line, column: 2, columnEncoding: 'codepoint' } : null} />,
    ));
    await select(9000);
    expect(invokeMock).toHaveBeenCalledWith('read_text_file', expect.objectContaining({ aroundLine: 9000 }));
    await select(12000);
    expect(monacoPropsSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      value: 'earlier\r\n🚀target\rlater', lineNumberOffset: 11998,
      revealLocation: { path, line: 12000, column: 2, columnEncoding: 'codepoint' },
    }));
    expect(container.textContent).toContain('11999');
    await act(async () => firstWindow.resolve({ content: 'older', startLine: 9000, truncatedByRange: true }));
    expect(monacoPropsSpy).not.toHaveBeenCalledWith(expect.objectContaining({ value: 'older' }));
    await select();
    expect(monacoPropsSpy).toHaveBeenLastCalledWith(expect.objectContaining({ value: 'head\npartial', lineNumberOffset: 0 }));
    expect(invokeMock.mock.calls.filter(([cmd, args]) => cmd === 'read_text_file' && args?.relativePath === path)).toHaveLength(3);
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === 'lsp_open_document')).toBe(false);
  });

  it('retries the current file after a read failure and ignores a late result in a different workspace', async () => {
    const path = 'notes.txt';
    const pending = createDeferred<{ content: string }>();
    const base = invokeMock.getMockImplementation()!;
    let attempts = 0;
    invokeMock.mockImplementation(async (cmd, args) => {
      if (cmd !== 'read_text_file' || args?.relativePath !== path) return base(cmd, args);
      if (args.workspacePath === '/other') return { content: 'Project B' };
      if (!attempts++) throw new Error('File temporarily unavailable');
      return pending.promise;
    });
    const select = (workspacePath: string) => act(async () => root.render(
      <CodePreviewPanel workspacePath={workspacePath} selectedPath={path} selectedGitFile={null} lang="en" />,
    ));
    await select('/workspace');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('File temporarily unavailable');
    await act(async () => container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
    expect(attempts).toBe(2);
    await select('/other');
    await act(async () => pending.resolve({ content: 'Project A' }));
    expect(monacoPropsSpy).toHaveBeenLastCalledWith(expect.objectContaining({ value: 'Project B' }));
    expect(monacoPropsSpy).not.toHaveBeenCalledWith(expect.objectContaining({ value: 'Project A' }));
  });

  it('retries a broken image with a new asset URL', async () => {
    await act(async () => root.render(
      <CodePreviewPanel workspacePath="/workspace" selectedPath="image.png" selectedGitFile={null} lang="en" />,
    ));
    const original = container.querySelector('img')!;
    await act(async () => { original.dispatchEvent(new Event('error')); });
    await act(async () => container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
    const image = container.querySelector('img')!;
    expect(image.src).toContain('asset://localhost/workspace/image.png');
    expect(image.src).not.toBe(original.src);
  });

  it('does not point at the last visible line if a requested location cannot be read', async () => {
    const path = 'scripts/example.py';
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (command, args) => {
      if (command !== 'read_text_file' || args?.relativePath !== path) return base(command, args);
      return args.aroundLine ? { content: 'last available line', startLine: 30, locationLine: 30, truncatedByRange: true }
        : { content: 'file head', truncatedByBytes: true };
    });
    await act(async () => root.render(
      <CodePreviewPanel workspacePath="/workspace" selectedPath={path} selectedGitFile={null} lang="en"
        selectedLocation={{ path, line: 7050, column: 70 }} />,
    ));
    expect(container.textContent).toContain('7050');
    expect(monacoPropsSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      value: 'file head', revealLocation: undefined,
    }));
    invokeMock.mockImplementation(async (command, args) => {
      if (command !== 'read_text_file' || args?.relativePath !== path) return base(command, args);
      return args.aroundLine ? { content: 'X'.repeat(90), startLine: 7050, truncatedByRange: true }
        : { content: 'new file head', truncatedByBytes: true };
    });
    await act(async () => [...container.querySelectorAll('button')].find(button => button.textContent === 'Retry')!.click());
    expect(monacoPropsSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      value: 'X'.repeat(90), lineNumberOffset: 7049, revealLocation: { path, line: 7050, column: 70 },
    }));
  });

  it('warms the selected file language intelligence asynchronously after the preview is ready', async () => {
    vi.useFakeTimers();

    try {
      await act(async () => {
        root.render(
          <CodePreviewPanel
            workspacePath="/workspace"
            selectedPath="scripts/example.py"
            selectedGitFile={null}
            selectedLocation={null}
            lang="en"
          />
        );
      });

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(
        invokeMock.mock.calls.some(
          ([command, args]) =>
            command === 'read_text_file' && args && args.relativePath === 'scripts/example.py'
        )
      ).toBe(true);
      expect(invokeMock.mock.calls.some(([command]) => command === 'lsp_open_document')).toBe(false);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(119);
      });

      expect(invokeMock.mock.calls.some(([command]) => command === 'lsp_open_document')).toBe(false);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });

      expect(
        invokeMock.mock.calls.some(
          ([command, args]) => command === 'lsp_open_document' && args?.relativePath === 'scripts/example.py'
        )
      ).toBe(true);
      expect(
        invokeMock.mock.calls.some(
          ([command, args]) => command === 'lsp_request' && args?.method === 'textDocument/documentSymbol'
        )
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('requests documentSymbol with a Windows file:///C:/ URI', async () => {
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'read_text_file') {
        return {
          path: String(args?.relativePath ?? ''),
          content: 'export const value = 1;\n',
          bytes: 24,
        };
      }
      if (command === 'lsp_open_document') {
        return { message: { opened: true, diagnostics: [], server: { running: true } } };
      }
      if (command === 'lsp_request') {
        return { message: { result: [] } };
      }
      if (command === 'lsp_close_document') {
        return true;
      }
      return undefined;
    });

    vi.useFakeTimers();
    try {
      await act(async () => {
        root.render(
          <CodePreviewPanel
            workspacePath="C:/proj"
            selectedPath="src/a.ts"
            selectedGitFile={null}
            selectedLocation={null}
            lang="en"
          />
        );
      });

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(200);
      });

      expect(invokeMock.mock.calls.some(
        ([command, args]) =>
          command === 'lsp_request'
          && args?.method === 'textDocument/documentSymbol'
          && (args?.params as { textDocument?: { uri?: string } } | undefined)?.textDocument?.uri === 'file:///C:/proj/src/a.ts'
      )).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('prioritizes the selected file read instead of waiting for background prewarm', async () => {
    const slowPrewarmRead = createDeferred<ReadFileResult>();
    let exampleReadCount = 0;

    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'read_text_file') {
        const relativePath = String(args?.relativePath ?? '');
        if (relativePath === 'scripts/example.py') {
          exampleReadCount += 1;
          if (exampleReadCount === 1) {
            return slowPrewarmRead.promise;
          }
          return { path: relativePath, content: 'def selected():\n    return 2\n', bytes: 0 };
        }
      }

      if (command === 'lsp_open_document') {
        return {
          message: {
            opened: true,
            diagnostics: [],
            server: {
              languageId: 'python',
              serverFamily: 'python',
              running: true,
              command: 'pyright-langserver --stdio',
              toolOrigin: 'external',
              toolSource: 'path',
              toolLabel: 'pyright-langserver',
              managedCachePath: null,
              pid: 1234,
              openDocuments: 1,
              stderrTail: [],
            },
          },
        };
      }

      if (command === 'lsp_request') {
        return { message: { result: null } };
      }

      throw new Error(`Unexpected command: ${command}`);
    });

    await act(async () => {
      root.render(
        <CodePreviewPanel
          workspacePath="/workspace"
          selectedPath={null}
          selectedGitFile={null}
          selectedLocation={null}
          lang="en"
          prewarmPaths={['scripts/example.py']}
        />
      );
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
    });

    await act(async () => {
      root.render(
        <CodePreviewPanel
          workspacePath="/workspace"
          selectedPath="scripts/example.py"
          selectedGitFile={null}
          selectedLocation={null}
          lang="en"
          prewarmPaths={['scripts/example.py']}
        />
      );
    });

    for (let index = 0; index < 5; index += 1) {
      await flushEffects();
    }

    expect(exampleReadCount).toBeGreaterThanOrEqual(2);
    expect(
      monacoPropsSpy.mock.calls.some((call) => (call[0] as { value?: string }).value?.includes('selected'))
    ).toBe(true);

    slowPrewarmRead.resolve({
      path: 'scripts/example.py',
      content: 'def stale():\n    return 1\n',
      bytes: 0,
    });
  });

  it('re-reads the open file when workspaceMutationVersion bumps (N4)', async () => {
    const baseImpl = invokeMock.getMockImplementation();
    let exampleReadCount = 0;
    let exampleContent = 'def run():\n    return 1\n';
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'read_text_file' && String(args?.relativePath ?? '') === 'scripts/example.py') {
        exampleReadCount += 1;
        return {
          path: 'scripts/example.py',
          content: exampleContent,
          bytes: 0,
        };
      }
      return await baseImpl!(command, args);
    });

    await act(async () => {
      root.render(
        <CodePreviewPanel
          workspacePath="/workspace"
          selectedPath="scripts/example.py"
          selectedGitFile={null}
          selectedLocation={null}
          lang="en"
        />
      );
    });

    for (let index = 0; index < 5; index += 1) {
      await flushEffects();
    }

    const initialReads = exampleReadCount;
    expect(initialReads).toBeGreaterThanOrEqual(1);
    expect(
      monacoPropsSpy.mock.calls.some((call) => (call[0] as { value?: string }).value?.includes('return 1'))
    ).toBe(true);

    // agent 修改文件：mutation version bump（noteWorkspaceMutation 的防抖版本递增）。
    exampleContent = 'def run():\n    return 2\n';
    await act(async () => {
      useAgentStore.setState((state) => ({
        ...state,
        workspaceMutationVersion: state.workspaceMutationVersion + 1,
      }));
    });

    for (let index = 0; index < 5; index += 1) {
      await flushEffects();
    }

    expect(exampleReadCount).toBeGreaterThan(initialReads);
    expect(
      monacoPropsSpy.mock.calls.some((call) => (call[0] as { value?: string }).value?.includes('return 2'))
    ).toBe(true);
  });

  it('discards a late read from before a workspace mutation, including on reopening the file', async () => {
    const previous = createDeferred<ReadFileResult>();
    const baseImpl = invokeMock.getMockImplementation()!;
    let reads = 0;
    const path = 'note.txt';
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'read_text_file' && args?.relativePath === path) {
        if (++reads === 1) return previous.promise;
        return { path, content: 'current', bytes: 7 };
      }
      return await baseImpl(command, args);
    });
    const select = (selectedPath: string | null) => act(async () => {
      root.render(<CodePreviewPanel workspacePath="/workspace" selectedPath={selectedPath} selectedGitFile={null} />);
    });
    await select(path);
    expect(reads).toBe(1);
    await act(async () => {
      useAgentStore.setState((state) => ({ workspaceMutationVersion: state.workspaceMutationVersion + 1 }));
    });
    expect(reads).toBe(2);
    await act(async () => previous.resolve({ path, content: 'stale', bytes: 5 }));
    await select(null);
    monacoPropsSpy.mockClear();
    await select(path);
    expect(monacoPropsSpy).toHaveBeenCalledWith(expect.objectContaining({ value: 'current' }));
    expect(reads).toBe(2);
  });

  it('keeps routine project and static diagnostics out of the code surface', async () => {
    useAgentStore.setState((state) => ({
      ...state,
      projectDiagnosticsReport: {
        available: true,
        projectTypes: ['python'],
        primaryProjectType: 'python',
        packageManager: null,
        packageJsonPath: null,
        ranAt: Date.now(),
        overallStatus: 'passed',
        stages: [
          {
            id: 'typecheck',
            scriptName: 'python-static',
            label: 'Python syntax',
            command: 'python3',
            args: ['-c', 'print(1)'],
            fallback: false,
            kind: 'python-static',
            category: 'syntax',
            success: true,
            status: 0,
            timedOut: false,
            stdout: 'Python syntax OK (1 files checked)',
            stderr: '',
            excerpt: 'Python syntax OK (1 files checked)',
          },
        ],
      },
    }));

    await act(async () => {
      root.render(
        <CodePreviewPanel
          workspacePath="/workspace"
          selectedPath="scripts/example.py"
          selectedGitFile={null}
          selectedLocation={null}
          lang="en"
        />
      );
    });

    for (let index = 0; index < 5; index += 1) {
      await flushEffects();
    }

    expect(container.textContent).not.toContain('scripts/example.py');
    expect(container.textContent).not.toContain(
      'Current file was included in project diagnostics and has no project-level issues'
    );
    expect(container.textContent).not.toContain('Project Diagnostics: 0');
    expect(container.textContent).not.toContain('Diagnostics: 0');
    expect(container.textContent).not.toContain('This file does not appear in the latest project diagnostics');
  });

  it('shows a concrete install hint when a language without built-in fallback is missing an LSP server', async () => {
    vi.useFakeTimers();

    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'read_text_file') {
        const relativePath = String(args?.relativePath ?? '');
        if (relativePath === 'src/lib.rs') {
          return {
            path: relativePath,
            content: 'pub fn add(left: i32, right: i32) -> i32 { left + right }\n',
            bytes: 0,
          };
        }
      }

      if (command === 'lsp_open_document') {
        throw new Error('无法为 `rust` 启动 LSP。已尝试:\nrust-analyzer: No such file or directory (os error 2)');
      }

      if (command === 'lsp_close_document') {
        return true;
      }

      throw new Error(`Unexpected command: ${command}`);
    });

    await act(async () => {
      root.render(
        <CodePreviewPanel
          workspacePath="/workspace"
          selectedPath="src/lib.rs"
          selectedGitFile={null}
          selectedLocation={null}
          lang="zh-CN"
        />
      );
    });

    try {
      await act(async () => {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(120);
      });

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(container.textContent).toContain('缺少 Rust LSP server');
      expect(container.textContent).toContain('rust-analyzer');
      expect(container.textContent).toContain('候选命令');
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows managed LSP progress from the background language layer without a persistent success badge', async () => {
    const openStarted = createDeferred<void>();
    const finishOpen = createDeferred<void>();
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'read_text_file') {
        const relativePath = String(args?.relativePath ?? '');
        if (relativePath === 'src/Main.java') {
          return {
            path: relativePath,
            content: 'class Main { int value() { return 1; } }\n',
            bytes: 0,
          };
        }
      }

      if (command === 'lsp_open_document') {
        openStarted.resolve();
        await finishOpen.promise;
        return {
          message: {
            opened: true,
            diagnostics: [],
            server: {
              languageId: 'java',
              serverFamily: 'java',
              running: true,
              command: '/Users/test/.codepapr/lsp-tools/java/jre/bin/java -jar launcher.jar',
              toolOrigin: 'managed',
              toolSource: 'managed-cache',
              toolLabel: 'JDTLS',
              managedCachePath: '/Users/test/.codepapr/lsp-tools/java',
              pid: 5678,
              openDocuments: 1,
              stderrTail: [],
            },
          },
        };
      }

      if (command === 'lsp_request') {
        const method = String(args?.method ?? '');
        if (method === 'textDocument/documentSymbol') {
          return { message: { result: [] } };
        }

        if (method === 'textDocument/hover') {
          return { message: { result: null } };
        }

        if (method === 'textDocument/definition') {
          return { message: { result: [] } };
        }
      }

      if (command === 'lsp_close_document') {
        return true;
      }

      throw new Error(`Unexpected command: ${command}`);
    });

    await act(async () => {
      root.render(
        <CodePreviewPanel
          workspacePath="/workspace"
          selectedPath="src/Main.java"
          selectedGitFile={null}
          selectedLocation={null}
          lang="zh-CN"
        />
      );
    });

    await act(async () => {
      await openStarted.promise;
    });

    try {
      await act(async () => {
        emitManagedLspStatus({
          workspacePath: '/workspace',
          languageId: 'java',
          phase: 'downloading',
          toolLabel: 'JDTLS',
          detail: '',
          cachePath: '/Users/test/.codepapr/lsp-tools/java',
        });
      });

      expect(container.textContent).toContain('正在下载托管 LSP: JDTLS');
      expect(container.textContent).toContain('/Users/test/.codepapr/lsp-tools/java');
    } finally {
      await act(async () => {
        finishOpen.resolve();
        await finishOpen.promise;
      });
    }

    expect(container.textContent).not.toContain('正在下载托管 LSP: JDTLS');
    expect(container.textContent).not.toContain('已使用托管工具: JDTLS');
  });

  it('avoids showing a truncated file as deleted lines in a diff and reloads it on mutation', async () => {
    const baseImpl = invokeMock.getMockImplementation()!;
    let truncated = true;
    const path = 'large.txt';
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'snapshot_file_content') return 'start\nend';
      if (command === 'read_text_file' && args?.relativePath === path) {
        return { path, content: truncated ? 'start' : 'start\nend', truncatedByBytes: truncated };
      }
      return await baseImpl(command, args);
    });
    await act(async () => {
      root.render(
        <CodePreviewPanel
          workspacePath="/workspace"
          selectedPath={path}
          selectedGitFile={{ path, mode: 'unstaged', indexStatus: '', worktreeStatus: 'M' }}
          lang="en"
        />
      );
    });
    expect(container.querySelector('[data-testid="monaco-diff-editor"]')).toBeNull();
    expect(container.textContent).toContain('complete comparison');
    truncated = false;
    await act(async () => {
      useAgentStore.setState((state) => ({ workspaceMutationVersion: state.workspaceMutationVersion + 1 }));
    });
    expect(container.querySelector('[data-testid="monaco-diff-editor"]')).not.toBeNull();
  });

  it('keeps a Markdown preview open on file updates but resets it in a different workspace', async () => {
    const path = 'notes.md';
    let content = '# Preview title';
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (command, args) =>
      command === 'read_text_file' && args?.relativePath === path ? { content } : base(command, args));
    const select = (workspacePath: string) => act(async () => root.render(
      <CodePreviewPanel workspacePath={workspacePath} selectedPath={path} selectedGitFile={null} lang="en" />,
    ));
    await select('/workspace');
    await act(async () => [...container.querySelectorAll('button')].find(button => button.textContent === 'Preview')!.click());
    expect(container.textContent).toContain('Preview title');
    content = '# Restored title';
    await act(async () => {
      useAgentStore.setState((state) => ({ workspaceMutationVersion: state.workspaceMutationVersion + 1 }));
    });
    expect(container.textContent).toContain('Restored title');
    expect(container.textContent).not.toContain('Preview title');
    content = '# Other project';
    await select('/another');
    expect(container.textContent).not.toContain('Restored title');
    expect(monacoPropsSpy).toHaveBeenCalledWith(expect.objectContaining({ value: '# Other project' }));
  });

  it('does not open disabled language servers when an agent changes the selected file', async () => {
    vi.useFakeTimers();
    const path = 'scripts/example.py';
    useAgentStore.setState((state) => ({
      workspacePath: '/workspace', settings: { ...state.settings, lspDisabledFamilies: ['python'] },
    }));
    try {
      await act(async () => root.render(
        <CodePreviewPanel workspacePath="/workspace" selectedPath={path} selectedGitFile={null} />,
      ));
      useAgentStore.getState().noteWorkspaceMutation([path], { scheduleDiagnostics: false });
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect(invokeMock.mock.calls.some(([command]) => command === 'lsp_open_document')).toBe(false);
      expect(monacoPropsSpy).toHaveBeenCalledWith(expect.objectContaining({ language: 'python' }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels old diff count workers on workspace changes and never renders a missing count as zero', async () => {
    const workers: FakeWorker[] = [];
    class FakeWorker {
      onmessage?: (event: { data: unknown }) => void;
      postMessage = vi.fn();
      terminate = vi.fn();
      constructor() {
        workers.push(this);
      }
    }
    vi.stubGlobal('Worker', FakeWorker);
    const path = 'log.txt';
    const file = { path, mode: 'unstaged' as const, indexStatus: '', worktreeStatus: 'M' };
    const before = 'old\n'.repeat(5000);
    invokeMock.mockImplementation(async (command, args) => command === 'snapshot_file_content'
      ? before : { content: args?.relativePath === path ? String(args.workspacePath) : '{}' });
    const select = (workspacePath: string) => act(async () => root.render(
      <CodePreviewPanel workspacePath={workspacePath} selectedPath={path} selectedGitFile={file} lang="en" />,
    ));
    try {
      await select('/workspace');
      expect(workers[0].postMessage).toHaveBeenCalledWith([before, '/workspace']);
      expect(container.textContent).not.toContain('Change Stat');
      await select('/other');
      expect(workers[0].terminate).toHaveBeenCalledOnce();
      await act(async () => workers[0].onmessage?.({ data: { added: 7, deleted: 6 } }));
      expect(container.textContent).not.toContain('Change Stat');
      await act(async () => workers[1].onmessage?.({ data: null }));
      expect(container.textContent).toContain('/other');
      expect(container.textContent).not.toContain('Change Stat');
      expect(workers[1].terminate).toHaveBeenCalledOnce();
      await select('/next');
      await act(async () => workers[2].onmessage?.({ data: { added: 1, deleted: 5001 } }));
      expect(container.textContent).toContain('+1/-5001');
      expect(workers[2].terminate).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('retains a same-file editor during refresh, removes it on deletion and never carries it to another workspace', async () => {
    const file = 'same.txt';
    const pending = createDeferred<{ content: string }>();
    const next = createDeferred<{ content: string }>();
    const read = vi.fn().mockResolvedValueOnce({ content: 'old' }).mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ content: 'returned' }).mockReturnValueOnce(next.promise);
    invokeMock.mockImplementation(async (_, args) => args?.relativePath === file ? read() : { content: '{}' });
    const render = (workspacePath: string) => act(async () => root.render(
      <CodePreviewPanel workspacePath={workspacePath} selectedPath={file} selectedGitFile={null} lang="en" />,
    ));
    const refresh = () => act(async () => {
      useAgentStore.setState(s => ({ workspaceMutationVersion: s.workspaceMutationVersion + 1 }));
    });
    const editor = () => container.querySelector('[data-testid="monaco-text-editor"]');
    await render('/workspace');
    const saved = editor();
    expect(saved).not.toBeNull();
    await refresh();
    expect(editor()).toBe(saved);
    expect(container.querySelector('[role="status"]')).not.toBeNull();
    await act(async () => pending.reject(new Error('File removed')));
    expect(editor()).toBeNull();
    expect(container.textContent).toContain('File removed');
    await refresh();
    expect(editor()).not.toBeNull();
    await render('/other');
    expect(editor()).toBeNull();
    await act(async () => next.resolve({ content: 'another project' }));
    expect(monacoPropsSpy).toHaveBeenLastCalledWith(expect.objectContaining({ value: 'another project' }));
  });

  it('does not show a previous diff while loading the same path in a different workspace', async () => {
    const next = createDeferred<{ content: string }>();
    const path = 'src/current.txt';
    const file = { path, mode: 'unstaged' as const, indexStatus: '', worktreeStatus: 'M' };
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'snapshot_file_content') return 'initial';
      if (command === 'read_text_file' && args?.relativePath === path) {
        return args.workspacePath === '/workspace' ? { content: 'workspace one' } : next.promise;
      }
      return { content: '{}' };
    });
    const select = (workspacePath: string) => act(async () => {
      root.render(<CodePreviewPanel workspacePath={workspacePath} selectedPath={path} selectedGitFile={file} lang="en" />);
    });
    await select('/workspace');
    expect(container.textContent).toContain('workspace one');
    await select('/another');
    expect(container.textContent).not.toContain('workspace one');
    expect(container.textContent).toContain('Loading the diff');
    expect(container.querySelector('[data-testid="monaco-diff-editor"]')).toBeNull();
    await act(async () => next.resolve({ content: 'workspace two' }));
    expect(container.textContent).toContain('workspace two');
  });

  it('refreshes cached LSP data alongside the restored file after an unscoped workspace mutation', async () => {
    vi.useFakeTimers();
    const base = invokeMock.getMockImplementation()!;
    let text = 'old()';
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'read_text_file' && args?.relativePath === 'scripts/example.py') return { content: text };
      return await base(command, args);
    });
    useAgentStore.setState({ workspacePath: '/workspace' });
    const opened = () => invokeMock.mock.calls.filter(([cmd]) => cmd === 'lsp_open_document').map(([, args]) => args.content);
    try {
      await act(async () => root.render(
        <CodePreviewPanel workspacePath="/workspace" selectedPath="scripts/example.py" selectedGitFile={null} />,
      ));
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(opened()).toEqual(['old()']);
      text = 'restored()';
      useAgentStore.getState().noteWorkspaceMutation(undefined, { scheduleDiagnostics: false });
      await act(async () => { await vi.advanceTimersByTimeAsync(160); });
      await act(async () => { await vi.advanceTimersByTimeAsync(170); });
      expect(monacoPropsSpy).toHaveBeenCalledWith(expect.objectContaining({ value: text }));
      expect(opened()).toEqual(['old()', 'restored()']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('loads git diff views for deleted files without trying to open the missing workspace file', async () => {
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'read_text_file') {
        const relativePath = String(args?.relativePath ?? '');
        throw new Error(`Unexpected file read: ${relativePath}`);
      }

      if (command === 'snapshot_file_content') {
        // shadow repo 读取 HEAD 版本（编辑器 diff 的 git 侧来源）
        return 'const removed = true;\n';
      }

      if (command === 'run_workspace_command') {
        const gitArgs = (args?.args as string[]) ?? [];
        if (gitArgs[0] === 'show') {
          return {
            command: 'git',
            args: gitArgs,
            status: 0,
            stdout: 'const removed = true;\n',
            stderr: '',
            timedOut: false,
          };
        }
      }

      throw new Error(`Unexpected command: ${command}`);
    });

    await act(async () => {
      root.render(
        <CodePreviewPanel
          workspacePath="/workspace"
          selectedPath="src/removed.ts"
          selectedGitFile={{
            path: 'src/removed.ts',
            mode: 'unstaged',
            indexStatus: '',
            worktreeStatus: 'D',
          }}
          selectedLocation={null}
          lang="en"
        />
      );
    });

    await flushEffects();
    await flushEffects();

    expect(container.querySelector('[data-testid="monaco-diff-editor"]')).not.toBeNull();
    expect(
      invokeMock.mock.calls.some(
        ([command, payload]) =>
          command === 'read_text_file' && payload?.relativePath === 'src/removed.ts'
      )
    ).toBe(false);
  });
});
