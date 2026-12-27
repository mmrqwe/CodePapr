import { useEffect, useRef } from 'react';
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api';
import 'monaco-editor/esm/vs/editor/contrib/find/browser/findController';
import { type EditorCloseAction, useEditorDialogEscape } from './useEditorDialogEscape';
import { useEditorInputs } from './useEditorInputs';
import type { PreviewTabView } from './usePreviewTab';
import {
  configureMonacoLanguageServices,
  detectMonacoThemeName,
} from './MonacoTextEditor';

interface MonacoDiffEditorProps {
  originalValue: string;
  tabView?: PreviewTabView;
  closeAction?: EditorCloseAction;
  modifiedValue: string;
  language?: string;
  minHeight?: number;
  ariaLabel?: string;
  /** Called once after the diff editor is created, exposing the raw
   *  monaco editor instance for glyph-margin decorations, view zones, etc. */
  onReady?: (editor: monaco.editor.IStandaloneDiffEditor) => void;
}

export function MonacoDiffEditor({
  originalValue,
  tabView,
  closeAction,
  modifiedValue,
  language = 'markdown',
  minHeight = 220,
  ariaLabel = '差异编辑器',
  onReady,
}: MonacoDiffEditorProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const bindEscape = useEditorDialogEscape(closeAction);
  const inputs = useEditorInputs({ originalValue, modifiedValue, ariaLabel, onReady });
  const closable = !!closeAction;
  const editorRef = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const originalModelRef = useRef<monaco.editor.ITextModel | null>(null);
  const modifiedModelRef = useRef<monaco.editor.ITextModel | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    configureMonacoLanguageServices();

    const initial = inputs.current;
    const originalModel = monaco.editor.createModel(initial.originalValue, language);
    const modifiedModel = monaco.editor.createModel(initial.modifiedValue, language);
    originalModelRef.current = originalModel;
    modifiedModelRef.current = modifiedModel;

    const editor = monaco.editor.createDiffEditor(container, {
      theme: detectMonacoThemeName(),
      automaticLayout: false,
      diffWordWrap: 'on',
      enableSplitViewResizing: true,
      hideUnchangedRegions: { enabled: false },
      ignoreTrimWhitespace: false,
      minimap: { enabled: false },
      originalEditable: false,
      readOnly: true,
      renderIndicators: true,
      renderOverviewRuler: true,
      scrollBeyondLastLine: false,
      useInlineViewWhenSpaceIsLimited: true,
      wordWrap: 'on',
      glyphMargin: true,
      accessibilitySupport: 'auto',
      ariaLabel: initial.ariaLabel,
    });

    editorRef.current = editor;
    const unbindOriginal = closable ? bindEscape(editor.getOriginalEditor()) : undefined;
    const unbindModified = closable ? bindEscape(editor.getModifiedEditor()) : undefined;
    // StrictMode 可能立即注销第一次挂载。等当前任务结束再开始 diff，
    // 避免对已销毁的 Monaco worker 提交计算。
    let attached = false;
    queueMicrotask(() => {
      if (editorRef.current !== editor) return;
      editor.setModel({ original: originalModel, modified: modifiedModel });
      attached = true;
      if (tabView?.diff) editor.restoreViewState(tabView.diff);
      inputs.current.onReady?.(editor);
    });
    const relayoutEditor = () => {
      editor.layout();
      (editor as unknown as { render?: (forceRedraw?: boolean) => void }).render?.(true);
    };
    const resizeObserver = new ResizeObserver(relayoutEditor);
    resizeObserver.observe(container);
    window.addEventListener('resize', relayoutEditor);

    return () => {
      resizeObserver.disconnect();
      window.removeEventListener('resize', relayoutEditor);
      unbindOriginal?.();
      unbindModified?.();
      if (attached && tabView) tabView.diff = editor.saveViewState();
      editor.dispose();
      originalModel.dispose();
      modifiedModel.dispose();
      editorRef.current = null;
      originalModelRef.current = null;
      modifiedModelRef.current = null;
    };
  }, [language, tabView, bindEscape, closable, inputs]);

  useEffect(() => {
    editorRef.current?.updateOptions({ ariaLabel });
  }, [ariaLabel]);

  useEffect(() => {
    const originalModel = originalModelRef.current;
    const modifiedModel = modifiedModelRef.current;
    const editor = editorRef.current;
    if (!originalModel || !modifiedModel || !editor) return;
    const beforeChanged = originalModel.getValue() !== originalValue;
    const afterChanged = modifiedModel.getValue() !== modifiedValue;
    if (!beforeChanged && !afterChanged) return;
    // Replacing text resets Monaco's selections and scroll positions on both sides.
    const view = editor.saveViewState();
    if (beforeChanged) originalModel.setValue(originalValue);
    if (afterChanged) modifiedModel.setValue(modifiedValue);
    if (view) editor.restoreViewState(view);
  }, [modifiedValue, originalValue]);

  return (
    <div
      ref={containerRef}
      className="h-full min-h-0 overflow-hidden rounded-xl border border-line bg-base transition-colors focus-within:border-accent-soft"
      style={{ minHeight }}
    />
  );
}
