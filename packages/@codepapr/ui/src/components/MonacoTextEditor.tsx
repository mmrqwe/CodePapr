import { useEffect, useRef } from 'react';
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api';
import {
  detectMonacoThemeName as detectMonacoThemeNameFromTheme,
  ensureMonacoThemeSync,
} from '../theme/monacoThemes';
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
import CssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker';
import HtmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker';
import JsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker';
import TsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker';
import 'monaco-editor/esm/vs/language/css/monaco.contribution';
import 'monaco-editor/esm/vs/language/html/monaco.contribution';
import 'monaco-editor/esm/vs/language/json/monaco.contribution';
import 'monaco-editor/esm/vs/language/typescript/monaco.contribution';
import 'monaco-editor/esm/vs/basic-languages/bat/bat.contribution';
import 'monaco-editor/esm/vs/basic-languages/bicep/bicep.contribution';
import 'monaco-editor/esm/vs/basic-languages/cpp/cpp.contribution';
import 'monaco-editor/esm/vs/basic-languages/csharp/csharp.contribution';
import 'monaco-editor/esm/vs/basic-languages/css/css.contribution';
import 'monaco-editor/esm/vs/basic-languages/dart/dart.contribution';
import 'monaco-editor/esm/vs/basic-languages/dockerfile/dockerfile.contribution';
import 'monaco-editor/esm/vs/basic-languages/fsharp/fsharp.contribution';
import 'monaco-editor/esm/vs/basic-languages/go/go.contribution';
import 'monaco-editor/esm/vs/basic-languages/graphql/graphql.contribution';
import 'monaco-editor/esm/vs/basic-languages/html/html.contribution';
import 'monaco-editor/esm/vs/basic-languages/ini/ini.contribution';
import 'monaco-editor/esm/vs/basic-languages/java/java.contribution';
import 'monaco-editor/esm/vs/basic-languages/javascript/javascript.contribution';
import 'monaco-editor/esm/vs/basic-languages/kotlin/kotlin.contribution';
import 'monaco-editor/esm/vs/basic-languages/less/less.contribution';
import 'monaco-editor/esm/vs/basic-languages/lua/lua.contribution';
import 'monaco-editor/esm/vs/basic-languages/markdown/markdown.contribution';
import 'monaco-editor/esm/vs/basic-languages/mysql/mysql.contribution';
import 'monaco-editor/esm/vs/basic-languages/objective-c/objective-c.contribution';
import 'monaco-editor/esm/vs/basic-languages/perl/perl.contribution';
import 'monaco-editor/esm/vs/basic-languages/pgsql/pgsql.contribution';
import 'monaco-editor/esm/vs/basic-languages/php/php.contribution';
import 'monaco-editor/esm/vs/basic-languages/powershell/powershell.contribution';
import 'monaco-editor/esm/vs/basic-languages/protobuf/protobuf.contribution';
import 'monaco-editor/esm/vs/basic-languages/python/python.contribution';
import 'monaco-editor/esm/vs/basic-languages/r/r.contribution';
import 'monaco-editor/esm/vs/basic-languages/ruby/ruby.contribution';
import 'monaco-editor/esm/vs/basic-languages/rust/rust.contribution';
import 'monaco-editor/esm/vs/basic-languages/scala/scala.contribution';
import 'monaco-editor/esm/vs/basic-languages/scss/scss.contribution';
import 'monaco-editor/esm/vs/basic-languages/shell/shell.contribution';
import 'monaco-editor/esm/vs/basic-languages/sql/sql.contribution';
import 'monaco-editor/esm/vs/basic-languages/swift/swift.contribution';
import 'monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution';
import 'monaco-editor/esm/vs/basic-languages/vb/vb.contribution';
import 'monaco-editor/esm/vs/basic-languages/xml/xml.contribution';
import 'monaco-editor/esm/vs/basic-languages/yaml/yaml.contribution';
import 'monaco-editor/min/vs/editor/editor.main.css';
import {
  type MonacoExternalMarker,
  type MonacoEditorPosition,
  type MonacoEditorNavigationLocation,
  type MonacoLspHoverResult,
  markerSeverityToValue,
} from '@codepapr/editor';
import { filterDeclaredModuleResolutionDiagnostics } from '../utils/editorWorkspaceModules';
import type { PreviewLocation } from '../utils/projectDiagnosticLocations';
import { editorColumn } from '../utils/editorLocation';
import { type EditorCloseAction, useEditorDialogEscape } from './useEditorDialogEscape';
import { movePreviewWindow, type PreviewTabView } from './usePreviewTab';
import { useEditorInputs } from './useEditorInputs';
import {
  summarizeEditorDiagnostics,
  type EditorDiagnosticsSummary,
} from '../utils/editorDiagnostics';

type MonacoWorkerEnvironment = {
  getWorker: (_moduleId: string, label: string) => Worker;
};

const globalHost = self as typeof self & { MonacoEnvironment?: MonacoWorkerEnvironment };
globalHost.MonacoEnvironment ??= {
  getWorker: (_moduleId, label) => {
    if (label === 'json') return new JsonWorker();
    if (label === 'css' || label === 'scss' || label === 'less') return new CssWorker();
    if (label === 'html' || label === 'handlebars' || label === 'razor') return new HtmlWorker();
    if (label === 'typescript' || label === 'javascript') return new TsWorker();
    return new EditorWorker();
  },
};

let didConfigureMonaco = false;
const EMPTY_DECLARED_MODULE_NAMES: readonly string[] = [];
const EMPTY_EXTERNAL_MARKERS: readonly MonacoExternalMarker[] = [];
const EMPTY_EXCLUDED_MARKER_OWNERS: readonly string[] = [];

function repaintMonacoEditor(editor: monaco.editor.IStandaloneCodeEditor | null): void {
  if (!editor) {
    return;
  }

  // An error banner can take space from the bottom of a short editor. Only
  // follow the caret if it was actually visible before the viewport shrank.
  const cursor = editor.getPosition();
  const box = cursor && editor.getScrolledVisiblePosition(cursor);
  const height = editor.getLayoutInfo().height;
  editor.layout();
  if (cursor && box && box.top >= 0 && box.top + box.height <= height &&
      box.top + box.height > editor.getLayoutInfo().height) {
    editor.revealPosition(cursor, monaco.editor.ScrollType.Immediate);
  }
  (editor as unknown as { render?: (forceRedraw?: boolean) => void }).render?.(true);
}

export function scheduleSecondPassRelayout(callback: () => void): void {
  if (typeof queueMicrotask === 'function') {
    queueMicrotask(callback);
    return;
  }

  globalThis.setTimeout(callback, 0);
}

export function detectMonacoThemeName(): string {
  return detectMonacoThemeNameFromTheme();
}

/** Share the editor's language and theme registration with Markdown snippets. */
export function colorizeMarkdownCode(code: string, language: string): Promise<string> {
  configureMonacoLanguageServices();
  return monaco.editor.colorize(code, language, { tabSize: 2 });
}

function ensureMonacoThemeAutoSync(): void {
  // 主题切换监听迁移到 theme/monacoThemes（按主题 token 生成 monaco 主题）。
  ensureMonacoThemeSync();
}

export function configureMonacoLanguageServices(): void {
  // 先注册/应用主题（defineTheme 必须在 setTheme 之前），再挂语言服务。
  ensureMonacoThemeAutoSync();
  if (didConfigureMonaco) return;
  didConfigureMonaco = true;

  const compilerOptions: monaco.languages.typescript.CompilerOptions = {
    allowJs: true,
    checkJs: true,
    jsx: monaco.languages.typescript.JsxEmit.ReactJSX,
    module: monaco.languages.typescript.ModuleKind.ESNext,
    moduleResolution: monaco.languages.typescript.ModuleResolutionKind.NodeJs,
    noEmit: true,
    strict: true,
    target: monaco.languages.typescript.ScriptTarget.ESNext,
  };

  monaco.languages.typescript.typescriptDefaults.setCompilerOptions(compilerOptions);
  monaco.languages.typescript.javascriptDefaults.setCompilerOptions(compilerOptions);
  monaco.languages.typescript.typescriptDefaults.setDiagnosticsOptions({
    noSemanticValidation: false,
    noSyntaxValidation: false,
    noSuggestionDiagnostics: false,
  });
  monaco.languages.typescript.javascriptDefaults.setDiagnosticsOptions({
    noSemanticValidation: false,
    noSyntaxValidation: false,
    noSuggestionDiagnostics: false,
  });
  monaco.languages.typescript.typescriptDefaults.setEagerModelSync(true);
  monaco.languages.typescript.javascriptDefaults.setEagerModelSync(true);

  monaco.languages.json.jsonDefaults.setDiagnosticsOptions({
    allowComments: true,
    enableSchemaRequest: true,
    validate: true,
    schemas: [],
  });
}

interface MonacoTextEditorProps {
  value: string;
  tabView?: PreviewTabView;
  closeAction?: EditorCloseAction;
  onChange?: (value: string) => void;
  language?: string;
  minHeight?: number;
  readOnly?: boolean;
  ariaLabel?: string;
  modelPath?: string;
  revealLocation?: PreviewLocation;
  lineNumberOffset?: number;
  onDiagnosticsChange?: (summary: EditorDiagnosticsSummary) => void;
  declaredModuleNames?: readonly string[];
  externalMarkers?: readonly MonacoExternalMarker[];
  externalMarkerOwner?: string;
  excludedDiagnosticMarkerOwners?: readonly string[];
  lspHoverProvider?: (position: MonacoEditorPosition) => Promise<MonacoLspHoverResult | null>;
  lspDefinitionProvider?: (
    position: MonacoEditorPosition
  ) => Promise<readonly MonacoEditorNavigationLocation[]>;
  onOpenLocation?: (location: MonacoEditorNavigationLocation) => void;
}

function toMonacoMarker(marker: MonacoExternalMarker): monaco.editor.IMarkerData {
  return {
    severity: markerSeverityToValue(marker.severity) as monaco.MarkerSeverity,
    message: marker.message,
    startLineNumber: marker.startLineNumber,
    startColumn: marker.startColumn,
    endLineNumber: marker.endLineNumber,
    endColumn: marker.endColumn,
    source: marker.source,
  };
}

function toModelUri(path: string | undefined): monaco.Uri | undefined {
  const trimmed = path?.trim();
  if (!trimmed) {
    return undefined;
  }

  const normalized = trimmed.replace(/\\/g, '/').replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
  const uri = monaco.Uri.parse(`file:///workspace/${normalized}`);
  // 只读预览与配置编辑可能同时显示同一文件，草稿永远独立于已保存的内容。
  return monaco.editor.getModel(uri) ? undefined : uri;
}

function summarizeModelDiagnostics(
  model: monaco.editor.ITextModel,
  declaredModuleNames: readonly string[],
  excludedMarkerOwners: readonly string[]
): EditorDiagnosticsSummary {
  const excludedOwners = new Set(excludedMarkerOwners);
  const visibleMarkers = monaco
    .editor
    .getModelMarkers({ resource: model.uri })
    .filter((marker) => !excludedOwners.has((marker as { owner?: string }).owner ?? ''));

  return summarizeEditorDiagnostics(
    filterDeclaredModuleResolutionDiagnostics(visibleMarkers, declaredModuleNames)
  );
}

export function MonacoTextEditor({
  value,
  tabView,
  closeAction,
  onChange,
  language = 'markdown',
  minHeight = 220,
  readOnly = false,
  ariaLabel = '编辑器',
  modelPath,
  revealLocation,
  lineNumberOffset = 0,
  onDiagnosticsChange,
  declaredModuleNames = EMPTY_DECLARED_MODULE_NAMES,
  externalMarkers = EMPTY_EXTERNAL_MARKERS,
  externalMarkerOwner = 'codepapr',
  excludedDiagnosticMarkerOwners = EMPTY_EXCLUDED_MARKER_OWNERS,
  lspHoverProvider,
  lspDefinitionProvider,
  onOpenLocation,
}: MonacoTextEditorProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const bindEscape = useEditorDialogEscape(closeAction);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const modelRef = useRef<monaco.editor.ITextModel | null>(null);
  const applyingValue = useRef(false);
  const appliedLocation = useRef<PreviewLocation>();
  const currentTab = useRef({ tabView, lineNumberOffset });
  const inputs = useEditorInputs({
    modelPath, value, language, readOnly, ariaLabel, tabView, lineNumberOffset, revealLocation,
    onChange, onDiagnosticsChange, declaredModuleNames, excludedDiagnosticMarkerOwners,
    lspHoverProvider, lspDefinitionProvider, onOpenLocation,
  });

  useEffect(() => {
    const model = modelRef.current;
    if (!model || !onDiagnosticsChange) {
      return;
    }

    onDiagnosticsChange(summarizeModelDiagnostics(model, declaredModuleNames, excludedDiagnosticMarkerOwners));
  }, [declaredModuleNames, excludedDiagnosticMarkerOwners, onDiagnosticsChange]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    configureMonacoLanguageServices();

    const initial = inputs.current;
    currentTab.current = { tabView: initial.tabView, lineNumberOffset: initial.lineNumberOffset };
    const model = monaco.editor.createModel(initial.value, initial.language, toModelUri(modelPath));
    modelRef.current = model;
    // Old focus and input events can arrive after the next file committed
    // but before React disposes this model.
    const isCurrent = () => modelRef.current === model && inputs.current.modelPath === modelPath;
    appliedLocation.current = undefined;

    const editor = monaco.editor.create(
      container,
      {
        model,
        theme: detectMonacoThemeName(),
        automaticLayout: false,
        minimap: { enabled: false },
        bracketPairColorization: { enabled: true },
        codeLens: !initial.readOnly,
        readOnly: initial.readOnly,
        domReadOnly: initial.readOnly,
        fontSize: 13,
        folding: true,
        formatOnPaste: true,
        formatOnType: true,
        glyphMargin: true,
        lineHeight: 20,
        links: true,
        matchBrackets: 'always',
        occurrencesHighlight: 'singleFile',
        quickSuggestions: true,
        scrollBeyondLastLine: false,
        showUnused: true,
        suggestOnTriggerCharacters: true,
        wordWrap: 'on',
        wrappingIndent: 'same',
        tabSize: 2,
        padding: { top: 12, bottom: 12 },
        guides: { bracketPairs: true, indentation: true },
        lineNumbersMinChars: 3,
        // 不给当前行铺满背景；编辑器只在 gutter 提示当前位置，避免
        // 点击普通文本时整行出现强烈色块。
        renderLineHighlight: 'gutter',
        overviewRulerBorder: false,
        hideCursorInOverviewRuler: true,
        accessibilitySupport: 'auto',
        ariaLabel: initial.ariaLabel,
      },
    );

    // 创建文本模型时 Monaco 已初始化服务。导航应注册到来源编辑器，卸载时解除。
    const opener = monaco.editor.registerEditorOpener({
      openCodeEditor(source, resource, selection) {
        const navigate = inputs.current.onOpenLocation;
        if (!navigate || source !== editor || !isCurrent() ||
            resource.toString() === model.uri.toString()) return false;
        const range = selection && 'startLineNumber' in selection ? selection : undefined;
        const point = selection && 'lineNumber' in selection ? selection : undefined;
        navigate({
          uri: resource.toString(),
          lineNumber: range?.startLineNumber ?? point?.lineNumber ?? 1,
          column: range?.startColumn ?? point?.column ?? 1,
          endLineNumber: range?.endLineNumber,
          endColumn: range?.endColumn,
        });
        return true;
      },
    });

    editorRef.current = editor;
    const saved = initial.tabView?.source;
    if (saved?.state && saved.offset === initial.lineNumberOffset) {
      editor.restoreViewState(saved.state);
      appliedLocation.current = initial.revealLocation;
    }
    // StrictMode's immediate replay must not record an unfinished initial reveal.
    let mounted = false;
    if (initial.tabView) queueMicrotask(() => { mounted = true; });
    const unbindEscape = bindEscape(editor);
    const contentSubscription = editor.onDidChangeModelContent(() => {
      if (!applyingValue.current && isCurrent()) inputs.current.onChange?.(editor.getValue());
    });
    const emitDiagnostics = () => {
      if (!isCurrent()) return;
      const live = inputs.current;
      live.onDiagnosticsChange?.(
        summarizeModelDiagnostics(model, live.declaredModuleNames, live.excludedDiagnosticMarkerOwners)
      );
    };
    const markerSubscription = monaco.editor.onDidChangeMarkers((resources) => {
      if (resources.some((resource) => resource.toString() === model.uri.toString())) {
        emitDiagnostics();
      }
    });
    const relayoutEditor = () => repaintMonacoEditor(editorRef.current);
    const resizeObserver = new ResizeObserver(relayoutEditor);
    resizeObserver.observe(container);
    window.addEventListener('resize', relayoutEditor);
    emitDiagnostics();

    return () => {
      resizeObserver.disconnect();
      window.removeEventListener('resize', relayoutEditor);
      contentSubscription.dispose();
      markerSubscription.dispose();
      opener.dispose();
      unbindEscape?.();
      const { tabView: tab, lineNumberOffset: offset } = currentTab.current;
      if (mounted && tab) tab.source = { offset, state: editor.saveViewState() };
      editor.dispose();
      model.dispose();
      editorRef.current = null;
      modelRef.current = null;
    };
  }, [modelPath, inputs, bindEscape]);

  // 保存和加载期间短暂只读。保留 Monaco 模型、选区、滚动位置和撤销栈。
  useEffect(() => {
    editorRef.current?.updateOptions({
      ariaLabel, readOnly, domReadOnly: readOnly, codeLens: !readOnly,
      lineNumbers: lineNumberOffset ? (line) => String(line + lineNumberOffset) : 'on',
      lineNumbersMinChars: Math.max(3, String(lineNumberOffset + (modelRef.current?.getLineCount() ?? 0)).length),
    });
  }, [ariaLabel, readOnly, lineNumberOffset, modelPath]);

  useEffect(() => {
    const oldOffset = currentTab.current.lineNumberOffset;
    currentTab.current = { tabView, lineNumberOffset };
    const model = modelRef.current;
    if (!model) return;
    const changed = model.getValue() !== value;
    if (!changed && oldOffset === lineNumberOffset) return;
    applyingValue.current = true;
    try {
      // Updating a preview resets Monaco's view. Editable models manage their own history.
      const view = !inputs.current.onChange ? editorRef.current?.saveViewState() : null;
      if (changed) model.setValue(value);
      if (view) editorRef.current?.restoreViewState(
        movePreviewWindow(view, oldOffset, lineNumberOffset, model.getLineCount(), inputs.current.revealLocation?.line),
      );
    } finally {
      applyingValue.current = false;
    }
  }, [value, lineNumberOffset, tabView, inputs]);

  useEffect(() => {
    const model = modelRef.current;
    if (model) {
      monaco.editor.setModelLanguage(model, language);
    }
  }, [language]);

  useEffect(() => {
    const model = modelRef.current;
    if (!model) {
      return;
    }
    monaco.editor.setModelMarkers(model, externalMarkerOwner, externalMarkers.map(toMonacoMarker));
  }, [externalMarkerOwner, externalMarkers, modelPath]);

  useEffect(() => {
    const model = modelRef.current;
    if (!model) {
      return;
    }

    const registrations: monaco.IDisposable[] = [];
    const isCurrent = () => modelRef.current === model && inputs.current.modelPath === modelPath;

    if (lspHoverProvider) {
      registrations.push(
        monaco.languages.registerHoverProvider(language, {
          provideHover: async (currentModel, position, token) => {
            if (currentModel !== model || !isCurrent() || token.isCancellationRequested) {
              return null;
            }

            const result = await inputs.current.lspHoverProvider?.({
              lineNumber: position.lineNumber,
              column: position.column,
            });
            if (token.isCancellationRequested || !isCurrent() || !result || result.contents.length === 0) {
              return null;
            }

            return {
              contents: result.contents.map((value) => ({ value })),
              range: result.range
                ? new monaco.Range(
                    result.range.startLineNumber,
                    result.range.startColumn,
                    result.range.endLineNumber,
                    result.range.endColumn
                  )
                : undefined,
            };
          },
        })
      );
    }

    if (lspDefinitionProvider) {
      registrations.push(
        monaco.languages.registerDefinitionProvider(language, {
          provideDefinition: async (currentModel, position, token) => {
            if (currentModel !== model || !isCurrent() || token.isCancellationRequested) {
              return [];
            }

            const result = await inputs.current.lspDefinitionProvider?.({
              lineNumber: position.lineNumber,
              column: position.column,
            });
            if (token.isCancellationRequested || !isCurrent() || !result || result.length === 0) {
              return [];
            }

            return result.map((location) => ({
              uri: monaco.Uri.parse(location.uri),
              range: new monaco.Range(
                location.lineNumber,
                location.column,
                location.endLineNumber ?? location.lineNumber,
                location.endColumn ?? location.column
              ),
            }));
          },
        })
      );
    }

    return () => {
      for (const registration of registrations) {
        registration.dispose();
      }
    };
  }, [language, lspDefinitionProvider, lspHoverProvider, modelPath, inputs]);

  useEffect(() => {
    const editor = editorRef.current;
    const model = modelRef.current;
    if (!editor || !model || appliedLocation.current === revealLocation) return;
    appliedLocation.current = revealLocation;
    if (!revealLocation) return;

    const safeLine = Math.floor(revealLocation.line) - lineNumberOffset;
    if (safeLine < 1 || safeLine > model.getLineCount()) return;
    const column = Math.max(Math.floor(revealLocation.column ?? 1), 1);
    const safeColumn = revealLocation.columnEncoding === 'codepoint'
      ? editorColumn(model.getLineContent(safeLine), column, revealLocation.columnEncoding)
      : Math.min(column, model.getLineMaxColumn(safeLine));
    if (safeColumn === undefined) return;
    const position = {
      lineNumber: safeLine,
      column: safeColumn,
    };

    editor.setPosition(position);
    editor.setSelection(new monaco.Range(safeLine, safeColumn, safeLine, safeColumn));
    editor.revealPositionInCenter(position, monaco.editor.ScrollType.Smooth);
    // Reading the file or loading Monaco can outlast the next input action.
    const active = document.activeElement;
    if (active?.closest('input, textarea, select, [contenteditable="true"], dialog[open], [role="dialog"]')
        && !containerRef.current?.contains(active)) return;
    editor.focus();
  }, [modelPath, revealLocation, lineNumberOffset]);

  return (
    <div
      ref={containerRef}
      className="h-full min-h-0 overflow-hidden rounded-xl border border-line bg-base transition-colors focus-within:border-accent-soft"
      style={{ minHeight }}
    />
  );
}
