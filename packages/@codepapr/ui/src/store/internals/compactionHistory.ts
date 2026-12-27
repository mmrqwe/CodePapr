import { renderTodoListDigest } from '@codepapr/core';
import { getTodoListContext } from '../../tools/todoListRegistry';
import { legacyContextMessages } from '../../utils/contextCompaction';
import { isModelVisibleUiMessage, projectSessionMessages } from '../../utils/contextSurface';
import { maybeGenerateContextCheckpoint } from './contextCheckpoint';
import { getContextSurfaceCached, hydrateSessionContext } from './contextSurfaceStore';
import type { CompactionSettings, UIMessage } from './types';

export function currentTodoDigest(sessionId: string | null): string | undefined {
  const context = sessionId && getTodoListContext(sessionId);
  return context && context.tasks.length ? renderTodoListDigest(context) : undefined;
}

/** A desktop archive may contain excluded rows or a different ordering from
 * the conversation the CLI, worker and summarizer actually received. */
export async function compactionHistory(workspace: string, sessionId: string, archive: UIMessage[]) {
  const surface = workspace ? await getContextSurfaceCached(workspace, sessionId) : null;
  const view = surface
    ? projectSessionMessages(archive, surface.nodes)
      ?? (await hydrateSessionContext(workspace, sessionId, archive)).messages
    : legacyContextMessages(archive);
  const same = view.length === archive.length && view.every((row, i) => row === archive[i]);
  return { surface, messages: same ? archive : view as UIMessage[] };
}

export interface CheckpointBoundary {
  insertIndex: number;
  selection?: { folded: UIMessage[]; retainedIds: string[]; archiveSize: number };
}

export function locateBoundary(archive: UIMessage[], view: UIMessage[], index: number): CheckpointBoundary {
  if (archive === view) return { insertIndex: index };
  const folded = view.slice(0, index);
  const retainedIds = view.slice(index).map(message => message.id);
  let insertIndex = view[index] ? archive.indexOf(view[index]) : archive.length;
  if (insertIndex < 0) throw new Error('Missing checkpoint boundary');
  // Reordered sessions can fold a row that physically follows retained rows.
  // Validate every folded row against the original prefix before committing.
  const foldedRows = new Set(folded);
  for (let i = archive.length - 1; i >= insertIndex; i--) {
    if (foldedRows.has(archive[i]) || archive[i].contextCheckpoint) {
      insertIndex = i + 1;
      break;
    }
  }
  return { insertIndex, selection: { folded, retainedIds, archiveSize: archive.length } };
}

/** Preserve the chosen view, while using live rows for the final generation,
 * updates to retained messages and any new messages appended during the save. */
export function checkpointHistory(
  archive: UIMessage[],
  boundary: CheckpointBoundary,
  checkpointId: string,
): UIMessage[] {
  const view = boundary.selection;
  if (!view) return archive;
  const byId = new Map(archive.map(message => [message.id, message]));
  const marker = byId.get(checkpointId);
  if (!marker) throw new Error('Missing committed checkpoint');
  const result = [...view.folded, marker];
  for (const id of view.retainedIds) {
    const row = byId.get(id);
    if (row && isModelVisibleUiMessage(row)) result.push(row);
  }
  for (let i = view.archiveSize + 1; i < archive.length; i++) {
    if (isModelVisibleUiMessage(archive[i])) result.push(archive[i]);
  }
  return result;
}

export async function generateSessionCheckpoint(
  settings: CompactionSettings,
  archive: UIMessage[],
  workspace: string,
  sessionId: string,
  isCurrent: () => boolean,
  force?: boolean,
  signal?: AbortSignal,
) {
  const { surface, messages } = await compactionHistory(workspace, sessionId, archive);
  if (!isCurrent() || signal?.aborted) return null;
  const checkpoint = await maybeGenerateContextCheckpoint(
    settings, messages, force, currentTodoDigest(sessionId), signal,
    {
      ...(force && { trigger: 'manual' }),
      generation: (surface?.generation ?? 0) + 1,
      parentGeneration: surface?.generation,
    },
    sessionId || undefined,
  );
  return checkpoint && { ...checkpoint, ...locateBoundary(archive, messages, checkpoint.insertIndex) };
}
