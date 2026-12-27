import { createStore } from 'zustand/vanilla';

export type SaveIssue = 'history' | 'undo' | 'other';

/** Per-open-workspace write status. Never retain message arrays or error text.
 * A queued snapshot can still fail, even when an earlier snapshot was saved. */
export class SessionWrites {
  readonly errors = createStore<ReadonlyMap<string, SaveIssue>>(() => new Map());
  private readonly pending = new Map<string, number>();
  private holds = 0;
  private trim?: () => void;

  /** Called before enqueue, including while an earlier writer holds the lock. */
  hold(ids: Iterable<string>) {
    const keys = [...ids];
    this.holds++;
    for (const id of keys) this.pending.set(id, (this.pending.get(id) ?? 0) + 1);
    return () => {
      for (const id of keys) {
        const count = this.pending.get(id)!;
        if (count === 1) this.pending.delete(id);
        else this.pending.set(id, count - 1);
      }
      this.holds--;
      if (!this.busy && this.trim) {
        const trim = this.trim;
        this.trim = undefined;
        trim();
      }
    };
  }

  // Metadata-only saves also need to finish before switching projects.
  get busy() { return this.holds > 0; }

  trimOnceIdle(trim: () => void) {
    if (this.busy) this.trim = trim;
  }

  mustKeep(id: string) {
    return this.pending.has(id) || this.errors.getState().has(id);
  }

  /** Only notify the first time a problem occurs, or when its cause changes. */
  reject(id: string, error: unknown) {
    const detail = String(error);
    const issue = detail.includes('session-history-conflict') ? 'history'
      : detail.includes('restore-history-conflict') ? 'undo' : 'other';
    const previous = this.errors.getState();
    if (previous.get(id) === issue) return false;
    this.errors.setState(new Map(previous).set(id, issue), true);
    return true;
  }

  accept(id: string) {
    const previous = this.errors.getState();
    if (!previous.has(id)) return;
    const next = new Map(previous);
    next.delete(id);
    this.errors.setState(next, true);
  }
}
