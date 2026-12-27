// @vitest-environment jsdom

import { act, StrictMode, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as monacoApi from 'monaco-editor/esm/vs/editor/editor.api';

const monacoMocks = vi.hoisted(() => {
  const models: Array<{
    value: string;
    uri: { toString: () => string };
    getValue: () => string;
    setValue: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    getLineCount: () => number;
    getLineMaxColumn: () => number;
  }> = [];

  const createModelMock = vi.fn((value: string, _language: string, uri?: { toString: () => string }) => {
    const model = {
      value,
      uri: uri ?? { toString: () => 'inmemory://model' },
      getValue: () => model.value,
      setValue: vi.fn((nextValue: string) => {
        model.value = nextValue;
      }),
      dispose: vi.fn(),
      getLineCount: () => model.value.split('\n').length,
      getLineContent: (line: number): string => model.value.split('\n')[line - 1] ?? '',
      getLineMaxColumn: (line = 1) => model.getLineContent(line).length + 1,
    };
    models.push(model);
    return model;
  });

  const createEditorMock = vi.fn(
    (
      _container: HTMLElement,
      options: { model: { getValue: () => string } },
    ) => ({
      getValue: () => options.model.getValue(),
      onDidChangeModelContent: vi.fn((_callback: () => void) => ({ dispose: vi.fn() })),
      layout: vi.fn(),
      updateOptions: vi.fn(),
      render: vi.fn(),
      dispose: vi.fn(),
      setPosition: vi.fn(),
      setSelection: vi.fn(),
      revealPositionInCenter: vi.fn(),
      revealPosition: vi.fn(),
      getPosition: vi.fn(() => ({ lineNumber: 71, column: 12 })),
      getLayoutInfo: vi.fn(() => ({ height: 228 })),
      getScrolledVisiblePosition: vi.fn(() => ({ top: 191, height: 20 })),
      saveViewState: vi.fn(() => ({
        cursorState: [{
          inSelectionMode: true, selectionStart: { lineNumber: 2, column: 1 }, position: { lineNumber: 3, column: 2 },
        }],
        viewState: { firstPosition: { lineNumber: 1, column: 1 }, firstPositionDeltaTop: -5, scrollLeft: 10 },
        contributionsState: {},
      })),
      restoreViewState: vi.fn(),
      focus: vi.fn(),
    })
  );

  return {
    models,
    createModelMock,
    createEditorMock,
    registerEditorOpenerMock: vi.fn((_opener: monacoApi.editor.ICodeEditorOpener) => ({ dispose: vi.fn() })),
    setModelLanguageMock: vi.fn(),
    setModelMarkersMock: vi.fn(),
    registerHoverProviderMock: vi.fn((_language: string, _provider: monacoApi.languages.HoverProvider) => ({ dispose: vi.fn() })),
    registerDefinitionProviderMock: vi.fn((_language: string, _provider: monacoApi.languages.DefinitionProvider) => ({ dispose: vi.fn() })),
  };
});

vi.mock('monaco-editor/esm/vs/editor/editor.api', () => ({
  editor: {
    ScrollType: { Smooth: 1, Immediate: 2 },
    createModel: monacoMocks.createModelMock,
    create: monacoMocks.createEditorMock,
    getModel: (uri: monacoApi.Uri) =>
      monacoMocks.models.find((model) => !model.dispose.mock.calls.length && model.uri.toString() === uri.toString()) ?? null,
    registerEditorOpener: monacoMocks.registerEditorOpenerMock,
    setTheme: vi.fn(),
    onDidChangeMarkers: vi.fn(() => ({ dispose: vi.fn() })),
    getModelMarkers: vi.fn(() => []),
    setModelLanguage: monacoMocks.setModelLanguageMock,
    setModelMarkers: monacoMocks.setModelMarkersMock,
  },
  languages: {
    register: vi.fn(),
    registerTokensProviderFactory: vi.fn(),
    onLanguageEncountered: vi.fn(),
    setLanguageConfiguration: vi.fn(),
    registerHoverProvider: monacoMocks.registerHoverProviderMock,
    registerDefinitionProvider: monacoMocks.registerDefinitionProviderMock,
    typescript: {
      JsxEmit: { ReactJSX: 1 },
      ModuleKind: { ESNext: 99 },
      ModuleResolutionKind: { NodeJs: 2 },
      ScriptTarget: { ESNext: 99 },
      typescriptDefaults: {
        setCompilerOptions: vi.fn(),
        setDiagnosticsOptions: vi.fn(),
        setEagerModelSync: vi.fn(),
      },
      javascriptDefaults: {
        setCompilerOptions: vi.fn(),
        setDiagnosticsOptions: vi.fn(),
        setEagerModelSync: vi.fn(),
      },
    },
    json: {
      jsonDefaults: {
        setDiagnosticsOptions: vi.fn(),
      },
    },
  },
  MarkerSeverity: {
    Error: 8,
    Warning: 4,
    Info: 2,
    Hint: 1,
  },
  Uri: {
    parse: vi.fn((value: string) => ({ toString: () => value })),
  },
  Range: class MockRange {
    constructor(
      readonly startLineNumber: number,
      readonly startColumn: number,
      readonly endLineNumber: number,
      readonly endColumn: number
    ) {}
  },
}));

vi.mock('monaco-editor/esm/vs/editor/editor.worker?worker', () => ({ default: class MockWorker {} }));
vi.mock('monaco-editor/esm/vs/language/css/css.worker?worker', () => ({ default: class MockWorker {} }));
vi.mock('monaco-editor/esm/vs/language/html/html.worker?worker', () => ({ default: class MockWorker {} }));
vi.mock('monaco-editor/esm/vs/language/json/json.worker?worker', () => ({ default: class MockWorker {} }));
vi.mock('monaco-editor/esm/vs/language/typescript/ts.worker?worker', () => ({ default: class MockWorker {} }));

vi.mock('monaco-editor/esm/vs/language/css/monaco.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/language/html/monaco.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/language/json/monaco.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/language/typescript/monaco.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/bat/bat.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/bicep/bicep.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/cpp/cpp.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/csharp/csharp.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/css/css.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/dart/dart.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/dockerfile/dockerfile.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/fsharp/fsharp.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/go/go.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/graphql/graphql.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/ini/ini.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/java/java.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/javascript/javascript.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/kotlin/kotlin.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/less/less.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/lua/lua.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/markdown/markdown.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/mysql/mysql.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/objective-c/objective-c.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/perl/perl.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/pgsql/pgsql.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/php/php.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/powershell/powershell.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/protobuf/protobuf.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/python/python.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/r/r.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/ruby/ruby.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/rust/rust.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/scala/scala.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/scss/scss.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/shell/shell.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/sql/sql.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/swift/swift.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/vb/vb.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/xml/xml.contribution', () => ({}));
vi.mock('monaco-editor/esm/vs/basic-languages/yaml/yaml.contribution', () => ({}));
vi.mock('monaco-editor/min/vs/editor/editor.main.css', () => ({}));

import { MonacoTextEditor } from './MonacoTextEditor';
import { usePreviewTab } from './usePreviewTab';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

class MockResizeObserver {
  observe = vi.fn();
  disconnect = vi.fn();
}

describe('MonacoTextEditor', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    monacoMocks.models.length = 0;
    monacoMocks.createModelMock.mockClear();
    monacoMocks.createEditorMock.mockClear();
    monacoMocks.registerEditorOpenerMock.mockClear();
    monacoMocks.setModelLanguageMock.mockClear();
    monacoMocks.setModelMarkersMock.mockClear();
    monacoMocks.registerHoverProviderMock.mockClear();
    monacoMocks.registerDefinitionProviderMock.mockClear();
    vi.mocked(monacoApi.editor.getModelMarkers).mockReturnValue([]);
    vi.stubGlobal('ResizeObserver', MockResizeObserver);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  it('keeps the same Monaco editor instance across controlled value rerenders', async () => {
    await act(async () => {
      root.render(
        <MonacoTextEditor
          value="A"
          onChange={() => undefined}
          language="markdown"
          modelPath="AGENTS.md"
        />
      );
    });

    expect(monacoMocks.createModelMock).toHaveBeenCalledTimes(1);
    expect(monacoMocks.createEditorMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        <MonacoTextEditor
          value="AB"
          onChange={() => undefined}
          language="markdown"
          modelPath="AGENTS.md"
        />
      );
    });

    expect(monacoMocks.createModelMock).toHaveBeenCalledTimes(1);
    expect(monacoMocks.createEditorMock).toHaveBeenCalledTimes(1);
    expect(monacoMocks.models[0]?.setValue).toHaveBeenCalledWith('AB');
  });

  it('does not send a previous document change to the next file during a tab switch', async () => {
    const previous = vi.fn();
    const current = vi.fn();
    function File({ path }: { path: string }) {
      useLayoutEffect(() => {
        // Focus changes can end input on the outgoing editor before passive disposal.
        if (path === 'b.md') monacoMocks.createEditorMock.mock.results[0]!.value.onDidChangeModelContent.mock.calls[0][0]();
      }, [path]);
      return <MonacoTextEditor modelPath={path} value={path} onChange={path === 'a.md' ? previous : current} />;
    }
    await act(async () => root.render(<File path="a.md" />));
    await act(async () => root.render(<File path="b.md" />));
    expect(current).not.toHaveBeenCalled();
    const active = monacoMocks.createEditorMock.mock.results.at(-1)!.value;
    active.onDidChangeModelContent.mock.calls[0][0]();
    expect(current).toHaveBeenCalledExactlyOnceWith('b.md');
  });

  it('ignores external marker owners when reporting local diagnostics', async () => {
    const onDiagnosticsChange = vi.fn();
    vi.mocked(monacoApi.editor.getModelMarkers).mockReturnValue([
      {
        owner: 'codepapr-lsp',
        severity: 8,
        message: 'LSP error',
        startLineNumber: 2,
        startColumn: 4,
      },
      {
        owner: 'typescript',
        severity: 4,
        message: 'Local warning',
        startLineNumber: 3,
        startColumn: 2,
      },
    ] as never);

    await act(async () => {
      root.render(
        <MonacoTextEditor
          value="const x = 1;"
          language="typescript"
          modelPath="src/example.ts"
          onDiagnosticsChange={onDiagnosticsChange}
          excludedDiagnosticMarkerOwners={["codepapr-lsp"]}
        />
      );
    });

    const lastSummary = onDiagnosticsChange.mock.calls.at(-1)?.[0];
    expect(lastSummary).toMatchObject({
      total: 1,
      errors: 0,
      warnings: 1,
    });
    expect(lastSummary?.items).toEqual([
      {
        severity: 'warning',
        message: 'Local warning',
        startLineNumber: 3,
        startColumn: 2,
      },
    ]);
  });

  it('retains the view across external updates and focuses only a new navigation request', async () => {
    const target = { path: 'readme.txt', line: 2, column: 1 };
    const select = (value: string, location = target) => act(async () => root.render(
      <MonacoTextEditor value={value} modelPath={target.path} readOnly revealLocation={location} />,
    ));
    await select('first\nsecond');
    const editor = monacoMocks.createEditorMock.mock.results[0]!.value;
    await select('first\nchanged');
    expect(editor.restoreViewState).toHaveBeenCalledExactlyOnceWith(editor.saveViewState.mock.results[0]?.value);
    expect(editor.focus).toHaveBeenCalledOnce();
    expect(editor.setSelection).toHaveBeenCalledOnce();
    await select('first\nchanged', { ...target, line: 1 });
    expect(editor.focus).toHaveBeenCalledTimes(2);
    expect(editor.setPosition).toHaveBeenLastCalledWith({ lineNumber: 1, column: 1 });
    const input = document.body.appendChild(document.createElement('input'));
    try {
      input.focus();
      await select('first\nchanged', { ...target, line: 2 });
      expect(editor.setPosition).toHaveBeenLastCalledWith({ lineNumber: 2, column: 1 });
      expect(editor.focus).toHaveBeenCalledTimes(2);
    } finally {
      input.remove();
    }
  });

  it('keeps the absolute selection and scroll while a refresh switches between a large-file window and the full file', async () => {
    const target = { path: 'log.txt', line: 900, column: 1 };
    const render = (offset: number) => act(async () => root.render(
      <MonacoTextEditor value={'row\n'.repeat(offset ? 60 : 1000)} modelPath={target.path} readOnly
        revealLocation={target} lineNumberOffset={offset} />,
    ));
    await render(898);
    const editor = monacoMocks.createEditorMock.mock.results.at(-1)!.value;
    await render(0);
    expect(editor.restoreViewState).toHaveBeenLastCalledWith({
      cursorState: [{
        inSelectionMode: true, selectionStart: { lineNumber: 900, column: 1 }, position: { lineNumber: 901, column: 2 },
      }],
      viewState: { firstPosition: { lineNumber: 899, column: 1 }, firstPositionDeltaTop: -5, scrollLeft: 10 },
      contributionsState: {},
    });
    // A user scroll after expansion belongs to the file, not to the old search.
    editor.saveViewState.mockReturnValueOnce({
      cursorState: [{
        inSelectionMode: true, selectionStart: { lineNumber: 910, column: 1 }, position: { lineNumber: 911, column: 2 },
      }],
      viewState: { firstPosition: { lineNumber: 903, column: 1 }, firstPositionDeltaTop: -3, scrollLeft: 8 },
      contributionsState: {},
    });
    await render(898);
    expect(editor.restoreViewState).toHaveBeenLastCalledWith({
      cursorState: [{
        inSelectionMode: true, selectionStart: { lineNumber: 12, column: 1 }, position: { lineNumber: 13, column: 2 },
      }],
      viewState: { firstPosition: { lineNumber: 5, column: 1 }, firstPositionDeltaTop: -3, scrollLeft: 8 },
      contributionsState: {},
    });
    expect(editor.focus).toHaveBeenCalledOnce();
    expect(editor.revealPositionInCenter).toHaveBeenCalledOnce();
    expect(editor.dispose).not.toHaveBeenCalled();
  });

  it('does not transfer an out-of-window selection to unrelated lines after the file grows', async () => {
    const target = { path: 'log.txt', line: 900, column: 1 };
    const render = (offset: number) => act(async () => root.render(
      <MonacoTextEditor value={'row\n'.repeat(offset ? 60 : 1000)} modelPath={target.path} readOnly
        revealLocation={target} lineNumberOffset={offset} />,
    ));
    await render(0);
    const editor = monacoMocks.createEditorMock.mock.results.at(-1)!.value;
    await render(859);
    const anchor = { lineNumber: 41, column: 1 };
    expect(editor.restoreViewState).toHaveBeenCalledWith(expect.objectContaining({
      cursorState: [{ inSelectionMode: false, selectionStart: anchor, position: anchor }],
      viewState: expect.objectContaining({ firstPosition: anchor }),
    }));
    expect(editor.focus).toHaveBeenCalledOnce();
  });

  it('restores a suspended tab without refocusing a past search, but never restores a different line window', async () => {
    const tabView = {};
    const target = { path: 'large.txt', line: 900, column: 1 };
    const render = (offset: number) => act(async () => root.render(
      <MonacoTextEditor tabView={tabView} value={'a\nb\nc'} modelPath={target.path} readOnly
        revealLocation={target} lineNumberOffset={offset} />,
    ));
    await render(898);
    const first = monacoMocks.createEditorMock.mock.results.at(-1)!.value;
    expect(first.setPosition).toHaveBeenCalledWith({ lineNumber: 2, column: 1 });
    await act(async () => root.render(null));
    expect(first.saveViewState).toHaveBeenCalledOnce();
    expect(first.dispose).toHaveBeenCalledOnce();
    await render(898);
    const back = monacoMocks.createEditorMock.mock.results.at(-1)!.value;
    expect(back.restoreViewState).toHaveBeenCalledExactlyOnceWith(first.saveViewState.mock.results[0]?.value);
    expect(back.setPosition).not.toHaveBeenCalled();
    expect(back.focus).not.toHaveBeenCalled();
    await act(async () => root.render(null));
    await render(897);
    const moved = monacoMocks.createEditorMock.mock.results.at(-1)!.value;
    expect(moved.restoreViewState).not.toHaveBeenCalled();
    expect(moved.setPosition).toHaveBeenCalledWith({ lineNumber: 3, column: 1 });
  });

  it('isolates same-name files, new search requests, and closed tabs under StrictMode', async () => {
    const location = { path: 'notes.md', line: 2, column: 1 };
    function Tab({ workspace, selected, visible }: {
      workspace: string; selected: typeof location | null; visible: boolean;
    }) {
      const { tabView } = usePreviewTab(workspace, selected?.path ?? null, null, selected);
      return visible && selected ? <MonacoTextEditor value={'first\nsecond'} modelPath={selected.path}
        tabView={tabView} readOnly revealLocation={selected} /> : null;
    }
    const render = (workspace: string, visible: boolean, selected: typeof location | null = location) =>
      act(async () => root.render(<StrictMode><Tab {...{ workspace, selected, visible }} /></StrictMode>));
    const editor = () => monacoMocks.createEditorMock.mock.results.at(-1)!.value;
    await render('/a', true);
    expect(editor().setPosition).toHaveBeenCalledOnce();
    await render('/a', false);
    await render('/a', true);
    expect(editor().restoreViewState).toHaveBeenCalledOnce();
    expect(editor().focus).not.toHaveBeenCalled();
    await render('/a', false);
    await render('/b', true);
    expect(editor().restoreViewState).not.toHaveBeenCalled();
    await render('/b', false);
    await render('/b', true, { ...location });
    expect(editor().restoreViewState).not.toHaveBeenCalled();
    expect(editor().setPosition).toHaveBeenCalledOnce();
    await render('/b', false, null);
    await render('/b', true);
    expect(editor().restoreViewState).not.toHaveBeenCalled();
  });

  it('maps search code points to UTF-16 on the original line without changing LSP columns', async () => {
    const prefix = '🚀'.repeat(180) + 'x'.repeat(80) + 'İ';
    const render = (encoding: 'codepoint' | 'utf16') => act(async () => root.render(
      <MonacoTextEditor value={'title\n' + prefix + 'marker'} modelPath="test.txt" readOnly
        lineNumberOffset={11998} revealLocation={{ path: 'test.txt', line: 12000, column: 262, columnEncoding: encoding }} />,
    ));
    await render('codepoint');
    const editor = monacoMocks.createEditorMock.mock.results[0]!.value;
    expect(editor.setPosition).toHaveBeenLastCalledWith({ lineNumber: 2, column: prefix.length + 1 });
    const options = editor.updateOptions.mock.calls.at(-1)![0];
    expect(options.lineNumbers(2)).toBe('12000');
    expect(options.lineNumbersMinChars).toBeGreaterThanOrEqual(5);
    await render('codepoint');
    expect(editor.setPosition).toHaveBeenCalledTimes(2);
    await render('utf16');
    expect(editor.setPosition).toHaveBeenLastCalledWith({ lineNumber: 2, column: 262 });
  });

  it('routes Monaco openCodeEditor requests through the onOpenLocation callback', async () => {
    const onOpenLocation = vi.fn();

    await act(async () => {
      root.render(
        <MonacoTextEditor
          value="const value = 1;"
          language="typescript"
          modelPath="src/example.ts"
          onOpenLocation={onOpenLocation}
          lspDefinitionProvider={async () => [
            {
              uri: 'file:///workspace/src/dep.ts',
              lineNumber: 5,
              column: 9,
              endLineNumber: 5,
              endColumn: 14,
            },
          ]}
        />
      );
    });

    expect(monacoMocks.registerDefinitionProviderMock).toHaveBeenCalledWith(
      'typescript',
      expect.any(Object)
    );

    const opener = monacoMocks.registerEditorOpenerMock.mock.calls[0]![0];
    const editor = monacoMocks.createEditorMock.mock.results[0]!.value as monacoApi.editor.ICodeEditor;
    const resource = monacoApi.Uri.parse('file:///workspace/src/dep.ts');
    expect(await opener.openCodeEditor({} as monacoApi.editor.ICodeEditor, resource)).toBe(false);
    expect(onOpenLocation).not.toHaveBeenCalled();

    expect(await opener.openCodeEditor(editor, resource, new monacoApi.Range(5, 9, 5, 14))).toBe(true);
    expect(onOpenLocation).toHaveBeenCalledWith({
      uri: 'file:///workspace/src/dep.ts',
      lineNumber: 5,
      column: 9,
      endLineNumber: 5,
      endColumn: 14,
    });
    expect(await opener.openCodeEditor(editor, resource, { lineNumber: 12, column: 3 })).toBe(true);
    expect(onOpenLocation).toHaveBeenLastCalledWith(expect.objectContaining({ lineNumber: 12, column: 3 }));

    await act(async () => root.render(null));
    expect(monacoMocks.registerEditorOpenerMock.mock.results[0]!.value.dispose).toHaveBeenCalledOnce();
    expect(await opener.openCodeEditor(editor, resource)).toBe(false);
  });

  it('keeps the last edit visible when an alert shrinks the panel, unless the user scrolled away', async () => {
    await act(async () => root.render(
      <MonacoTextEditor value={'line\n'.repeat(70) + 'Last lineXYZ'} onChange={vi.fn()} modelPath="command.md" />,
    ));
    const editor = monacoMocks.createEditorMock.mock.results[0]!.value;
    const shrink = () => {
      editor.getLayoutInfo.mockReturnValueOnce({ height: 228 }).mockReturnValue({ height: 192 });
      window.dispatchEvent(new Event('resize'));
    };
    shrink();
    expect(editor.revealPosition).toHaveBeenCalledWith({ lineNumber: 71, column: 12 }, monacoApi.editor.ScrollType.Immediate);
    editor.getScrolledVisiblePosition.mockReturnValue({ top: 500, height: 20 });
    shrink();
    editor.getScrolledVisiblePosition.mockReturnValue({ top: 60, height: 20 });
    shrink();
    expect(editor.revealPosition).toHaveBeenCalledOnce();
    expect(editor.focus).not.toHaveBeenCalled();
  });

  it('retains the draft model and its undo history across a temporary save lock', async () => {
    const form = (saving: boolean) => (
      <MonacoTextEditor value="draft" modelPath=".CodePapr/AGENTS.md" readOnly={saving} ariaLabel={saving ? 'Saving' : 'Rules'} />
    );
    await act(async () => root.render(form(false)));
    await act(async () => root.render(form(true)));
    await act(async () => root.render(form(false)));

    expect(monacoMocks.createModelMock).toHaveBeenCalledOnce();
    expect(monacoMocks.createEditorMock).toHaveBeenCalledOnce();
    const editor = monacoMocks.createEditorMock.mock.results[0]!.value;
    expect(editor.updateOptions).toHaveBeenCalledWith(expect.objectContaining({ readOnly: true, domReadOnly: true }));
    expect(editor.updateOptions).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: false, ariaLabel: 'Rules' }));
    expect(monacoMocks.models[0]!.setValue).not.toHaveBeenCalled();
  });

  it('isolates an editable draft from a simultaneous preview of the same path', async () => {
    const pair = (draft: string) => (
      <>
        <MonacoTextEditor value="saved" modelPath=".CodePapr/AGENTS.md" readOnly />
        <MonacoTextEditor value={draft} modelPath=".CodePapr/AGENTS.md" />
      </>
    );
    await act(async () => root.render(pair('draft')));
    await act(async () => root.render(pair('edited')));
    expect(monacoMocks.models.map((model) => model.uri.toString())).toEqual([
      'file:///workspace/.CodePapr/AGENTS.md', 'inmemory://model',
    ]);
    expect(monacoMocks.models.map((model) => model.getValue())).toEqual(['saved', 'edited']);
  });

  it('drops hover and definition results for a closed model, even when its path is reopened', async () => {
    let resume!: () => void;
    const pending = new Promise<void>((resolve) => { resume = resolve; });
    const onHover = vi.fn(async () => { await pending; return { contents: ['old'] }; });
    const onDefinition = vi.fn(async () => {
      await pending;
      return [{ uri: 'file:///workspace/old.py', lineNumber: 2, column: 1 }];
    });
    const preview = (path: string) => (
      <MonacoTextEditor modelPath={path} value="source" language="python"
        lspDefinitionProvider={onDefinition} lspHoverProvider={onHover} />
    );
    await act(async () => root.render(preview('dir/a #1.py')));
    const model = monacoMocks.models[0] as unknown as monacoApi.editor.ITextModel;
    expect(model.uri.toString()).toBe('file:///workspace/dir/a%20%231.py');
    const pos = { lineNumber: 1, column: 1 } as monacoApi.Position;
    const token = { isCancellationRequested: false } as monacoApi.CancellationToken;
    const hover = monacoMocks.registerHoverProviderMock.mock.calls[0]![1].provideHover(model, pos, token);
    const defs = monacoMocks.registerDefinitionProviderMock.mock.calls[0]![1].provideDefinition(model, pos, token);
    expect(onHover).toHaveBeenCalledOnce();
    expect(onDefinition).toHaveBeenCalledOnce();
    await act(async () => root.render(preview('different.py')));
    await act(async () => root.render(preview('dir/a #1.py')));
    resume();
    expect(await hover).toBeNull();
    expect(await defs).toEqual([]);
  });
});
