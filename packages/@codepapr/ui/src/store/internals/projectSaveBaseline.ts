import { enqueueProjectStateSave, retryProjectMeta, saveProjectMeta } from '../../utils/projectStorage';
import { RestoreHistoryBaseline, type RestoreSource } from './restoreHistory';
import { SessionWrites } from './sessionWrites';
import type { PendingRestoreUndo } from './types';

type PendingUndo = ReturnType<RestoreHistoryBaseline['prepare']>;

/** One instance per open project, advanced only by its ordered write queue. */
export class ProjectSaveBaseline {
  readonly restore: RestoreHistoryBaseline;
  readonly writes = new SessionWrites();
  private readonly metadata = new Map<string, string>();
  private readonly failed = new Map<string, string | undefined>();
  private failedUndo: PendingUndo = null;
  private failedPath?: string;
  compatibilityShape?: string;
  purgePending = false;

  constructor(undos: PendingRestoreUndo[] = [], rawUndos?: string, loaded?: Record<string, unknown>, source?: RestoreSource) {
    this.restore = new RestoreHistoryBaseline(undos, rawUndos, source);
    if (!loaded) return;
    // Seed only the keys that autosave owns. Extensions and undo history
    // can be large and have their own persistence paths.
    for (const key of [
      'active_session_id', 'conversation_stats', 'session_conversation_stats',
      'session_todo_lists', 'skill_enabled_by_id', 'project_diagnostics_report',
    ]) {
      if (Object.hasOwn(loaded, key)) this.metadata.set(key, JSON.stringify(loaded[key]));
    }
  }

  get hasUndoError() { return !!this.failedUndo; }
  get hasMetadataErrors() { return this.hasUndoError || this.failed.size > 0; }

  async saveMetadata(path: string, key: string, value: unknown) {
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(value);
      if (this.failed.has(key)) {
        await retryProjectMeta(path, key, serialized, this.metadata.get(key) ?? null);
      } else {
        if (this.metadata.has(key) && this.metadata.get(key) === serialized) return;
        await saveProjectMeta(path, key, value);
      }
      this.accept(key, serialized);
    } catch (err) {
      this.failedPath = path;
      this.failed.set(key, serialized);
      throw err;
    }
  }

  private accept(key: string, serialized: string) {
    this.metadata.set(key, serialized);
    this.failed.delete(key);
    this.compatibilityShape = undefined;
  }

  async saveStandaloneUndo(path: string, pending: PendingUndo) {
    // A newer edit may have moved the stack into a session transaction.
    if (!pending) {
      this.failedUndo = null;
      return;
    }
    try {
      if (this.failedUndo) {
        await retryProjectMeta(path, 'pending_restore_undos', pending.update.value, pending.update.expectedRevision);
      } else {
        await saveProjectMeta(path, 'pending_restore_undos', pending.stored, pending.update.expectedRevision);
      }
      pending.commit();
      this.failedUndo = null;
    } catch (err) {
      this.failedPath = path;
      this.failedUndo = pending;
      throw err;
    }
  }

  async retryMetadata(path: string) {
    if (!this.hasMetadataErrors || path !== this.failedPath) return;
    const release = this.writes.hold([]);
    // Re-read failures inside the queue. A queued newer save or deletion
    // can replace a failed value and advance its last acknowledged version.
    await enqueueProjectStateSave(path, async () => {
      if (this.writes.errors.getState().size) return;
      if (this.failedUndo && this.failedUndo.update.expectedRevision === this.restore.expectedRevision) {
        await this.saveStandaloneUndo(path, this.failedUndo).catch(() => undefined);
      }
      for (const [key, value] of this.failed) {
        if (value === undefined) continue;
        try {
          await retryProjectMeta(path, key, value, this.metadata.get(key) ?? null);
          this.accept(key, value);
        } catch {
          // Keep this failure visible to the exit prompt and try the other keys.
        }
      }
    }).finally(release);
  }
}
