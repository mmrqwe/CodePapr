import { useCallback } from 'react';
import { KeyCode, type editor } from 'monaco-editor/esm/vs/editor/editor.api';
import { useEditorInputs } from './useEditorInputs';

export interface EditorCloseAction {
  label: string;
  run: () => void;
}

/** Monaco prevents every Escape from its text area, even when no command owns it.
 * Register a fallback on the actual editor pane, leaving its own gestures first. */
export function useEditorDialogEscape(close?: EditorCloseAction) {
  const current = useEditorInputs(close);

  return useCallback((pane: editor.IStandaloneCodeEditor) => {
    if (!current.current) return;
    let blocked = false;
    const keys = pane.onKeyDown(({ browserEvent: event }) => {
      blocked = event.repeat || event.isComposing || event.keyCode === 229;
    });
    const action = pane.addAction({
      id: 'codepapr.closeEditorDialog',
      label: current.current.label,
      keybindings: [KeyCode.Escape],
      keybindingContext: 'editorTextFocus && !isComposing && !findWidgetVisible && !editorHasSelection' +
        ' && !editorHasMultipleSelections && !editorHoverVisible && !suggestWidgetVisible && !inSnippetMode',
      run: () => { if (!blocked) current.current?.run(); },
    });
    return () => {
      action.dispose();
      keys.dispose();
    };
  }, [current]);
}
