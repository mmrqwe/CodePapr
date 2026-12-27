import { sha256 } from '@codepapr/common';
import { workspacePathKey } from '../../utils/workspaceIdentity';
import { MAX_RESTORE_UNDOS } from './defaults';
import { sanitizeMessageForPersistence } from './persistence';
import type { PendingRestoreUndo, UIMessage } from './types';

/** Only workspaceHistory supplies this for metadata read from the project DB. */
export interface RestoreSource {
  legacyRoot?: string;
  unbound: PendingRestoreUndo[];
  migrate?: boolean;
}

/** Mutable only inside the per-workspace save queue, like the message baseline.
 *  Reopening a project creates a fresh instance even if the path is unchanged. */
export class RestoreHistoryBaseline {
  private revision: string;
  private retrySession?: string;

  constructor(private saved: PendingRestoreUndo[] = [], raw?: string, private source?: RestoreSource) {
    this.revision = raw === undefined ? '' : sha256(raw);
  }

  get expectedRevision() { return this.revision; }

  forgetUnbound(sessionId: string) {
    if (this.source) this.source.unbound = this.source.unbound.filter(entry => entry.sessionId !== sessionId);
  }

  commitDeletion(sessionId: string, revision: string) {
    this.forgetUnbound(sessionId);
    this.saved = this.saved.filter((entry) => entry.sessionId !== sessionId);
    this.revision = revision;
    if (this.retrySession === sessionId) this.retrySession = undefined;
  }

  prepare(entries: PendingRestoreUndo[], owner?: string, path?: string) {
    // Clearing a session must check this revision and prune its checkpoints
    // even if the owner has no undo entries. Retry a failed clear as a unit.
    if (!owner && !this.retrySession && !(path && this.source?.migrate)
        && (this.saved === entries || (this.saved.length === entries.length
        && this.saved.every((item, index) => item === entries[index])))) {
      return null;
    }
    if (path && entries.some(entry => entry.workspacePath !== path)) throw new Error('restore-history-conflict');
    // Keep the original path for older readers. Only validated entries from
    // the active project are portable. Unbound legacy rows stay unbound.
    const stored = path ? [
      ...(this.source?.unbound ?? []), ...entries.map(entry => ({ ...entry, scope: 'project' })),
    ] : entries;
    const value = JSON.stringify(stored);
    this.retrySession = owner ?? this.retrySession;
    return {
      stored,
      sessionId: this.retrySession,
      update: { value, expectedRevision: this.revision },
      commit: () => {
        this.saved = entries;
        if (this.source) this.source.migrate = false;
        this.revision = sha256(value);
        this.retrySession = undefined;
      },
    };
  }
}

function validMessage(message: UIMessage): boolean {
  if (typeof message?.id !== 'string' || !message.id || typeof message.content !== 'string'
      || !['user', 'assistant', 'error'].includes(message.role)) return false;
  const { images, toolInvocations } = message;
  if (images != null && (!Array.isArray(images) || images.some((image) =>
    !image || (image.path != null && typeof image.path !== 'string')))) return false;
  if (toolInvocations == null) return true;
  if (!Array.isArray(toolInvocations)) return false;
  return toolInvocations.every((tool) => {
    if (!tool || typeof tool !== 'object') return false;
    const nested = tool.subagentToolInvocations;
    return nested == null || (Array.isArray(nested) && nested.every((child) => child && typeof child === 'object'));
  });
}

function isUndo(value: unknown, sessions: Set<string>): value is PendingRestoreUndo & { scope?: unknown } {
  const entry = value as Partial<PendingRestoreUndo> | null;
  return typeof entry?.workspacePath === 'string' && entry.workspacePath.length > 0
    && (entry.sessionId === null || (typeof entry.sessionId === 'string' && sessions.has(entry.sessionId)))
    && typeof entry.filesRestored === 'boolean'
    && (entry.interrupted == null || (entry.interrupted === true && entry.sessionId === null
      && entry.filesRestored && /^[a-f0-9]{40}$/i.test(entry.backupSha ?? '')))
    && (entry.answeredQuestionId == null || typeof entry.answeredQuestionId === 'string')
    && (entry.backupSha == null || typeof entry.backupSha === 'string')
    && Array.isArray(entry.truncatedMessages)
    && entry.truncatedMessages.every(validMessage)
    && !!entry.removedCheckpoints && typeof entry.removedCheckpoints === 'object'
    && !Array.isArray(entry.removedCheckpoints)
    && Object.values(entry.removedCheckpoints).every((anchor) =>
      typeof anchor?.sha === 'string' && anchor.sessionId === entry.sessionId);
}

// A project can move between operating systems. Interpret the saved path's
// own syntax, keeping POSIX names case-sensitive and backslashes literal.
function rootKey(path: string) {
  // Do not probe a legacy path. It may now belong to another project.
  return workspacePathKey(path, /^(?:[a-z]:[\\/]|\\\\)/i.test(path));
}

function localMessage(message: UIMessage, origin: string): UIMessage {
  const saved = sanitizeMessageForPersistence(message);
  if (!saved.images?.length) return saved;
  // Only project chat images can move with the project. Never pass an old
  // absolute attachment path to the host or the asset protocol.
  const images = saved.images.flatMap(image => {
    const ref = image.path?.replace(/\\/g, '/') ?? '';
    if (/^(?:(?:\.CodePapr\/)?chat-images\/)?[^/:]+$/.test(ref)) return [image];
    const match = /^(.*)\/(\.CodePapr\/chat-images\/[^/:]+)$/.exec(ref);
    return match && rootKey(origin) === rootKey(match[1]) ? [{ ...image, path: match[2] }] : [];
  });
  return { ...saved, images };
}

export function readRestoreHistory(
  value: unknown, path: string, sessions: Set<string>, source?: RestoreSource,
): PendingRestoreUndo[] {
  if (!Array.isArray(value)) return [];
  // The original bytes still establish the CAS revision. Never propagate
  // embedded image payloads from older entries into a newly saved stack.
  const active: PendingRestoreUndo[] = [];
  const current = rootKey(path);
  const previous = source?.legacyRoot && rootKey(source.legacyRoot);
  for (let index = value.length - 1; index >= 0; index--) {
    const entry = value[index];
    if (!isUndo(entry, sessions)) continue;
    const { scope, workspacePath, ...rest } = entry;
    const origin = rootKey(workspacePath);
    const bound = origin === current || (source && (scope === 'project' || origin === previous));
    // A copied legacy stack cannot evict a current project's recent resets.
    const destination = bound ? active : source?.unbound;
    if (!destination || destination.length >= MAX_RESTORE_UNDOS) continue;
    if (bound && source && scope !== 'project') source.migrate = true;
    destination.unshift({
      ...rest, workspacePath: bound ? path : workspacePath,
      truncatedMessages: rest.truncatedMessages.map(message => localMessage(message, workspacePath)),
    });
  }
  return active;
}
