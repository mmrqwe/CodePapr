import { useMemo } from 'react';
import type { editor, IPosition } from 'monaco-editor/esm/vs/editor/editor.api';
import type { PreviewLocation } from '../utils/projectDiagnosticLocations';
import type { GitFileSelection } from '../utils/workspaceGitPanel';

export interface PreviewTabView {
  source?: { offset: number; state: editor.ICodeEditorViewState | null };
  diff?: editor.IDiffEditorViewState | null;
}

/** Monaco saves positions relative to the loaded text, not to the file. */
export function movePreviewWindow(
  state: editor.ICodeEditorViewState, previousOffset: number, offset: number, lineCount: number, target?: number,
): editor.ICodeEditorViewState {
  if (previousOffset === offset) return state;
  const move = (point: IPosition) => {
    const lineNumber = point.lineNumber + previousOffset - offset;
    return lineNumber >= 1 && lineNumber <= lineCount ? { lineNumber, column: point.column } : null;
  };
  const firstPosition = move(state.viewState.firstPosition) ?? {
    lineNumber: Math.min(lineCount, Math.max(1, (target ?? 1) - offset)), column: 1,
  };
  return {
    cursorState: state.cursorState.map(cursor => {
      const start = move(cursor.selectionStart);
      const end = move(cursor.position);
      if (start && end) return { ...cursor, selectionStart: start, position: end };
      const position = end ?? start ?? firstPosition;
      return { inSelectionMode: false, selectionStart: position, position };
    }),
    viewState: { ...state.viewState, firstPosition },
    // Folding and decorations can refer to rows outside the new window.
    contributionsState: {},
  };
}

// Keep only the current tab's view while the conversation is visible. A new
// navigation (even to the same search result) gets its own position again.
export function usePreviewTab(
  workspacePath: string,
  selectedPath: string | null,
  selectedGitFile: GitFileSelection | null,
  selectedLocation: PreviewLocation | null,
) {
  return useMemo(() => {
    const tabView: PreviewTabView = {};
    return { workspacePath, selectedPath, selectedGitFile, selectedLocation, tabView };
  }, [workspacePath, selectedPath, selectedGitFile, selectedLocation]);
}
