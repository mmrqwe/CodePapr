import { invoke } from '@tauri-apps/api/core';
import { lspFamilyFromLanguageId } from '../utils/lspFamilies';

export interface LspConnectionHandle {
  languageId: string;
  workspacePath: string;
  acquiredAt: number;
  lastUsedAt: number;
  refCount: number;
  activeDocuments: Set<string>;
}

export interface LspConnectionPool {
  acquire(languageId: string, workspacePath: string): Promise<LspConnectionHandle>;
  release(handle: LspConnectionHandle): void;
  closeAll(): Promise<void>;
  closeWorkspace?(workspacePath: string): Promise<void>;
}

// JS/TS/TSX, C/C++ and CSS/SCSS share processes. Count leases by the same
// family as the backend so evicting an idle alias never stops its active peer.
function keyFor(language: string, workspace: string) {
  return (lspFamilyFromLanguageId(language) ?? language) + ':' + workspace;
}

class GlobalLspConnectionPool implements LspConnectionPool {
  private readonly connections = new Map<string, LspConnectionHandle>();
  private readonly maxPoolSize = 10;

  async acquire(languageId: string, workspacePath: string): Promise<LspConnectionHandle> {
    const key = keyFor(languageId, workspacePath);
    const current = this.connections.get(key);
    if (current) {
      current.lastUsedAt = Date.now();
      current.refCount++;
      return current;
    }

    const handle = {
      languageId, workspacePath, acquiredAt: Date.now(), lastUsedAt: Date.now(),
      refCount: 1, activeDocuments: new Set<string>(),
    };
    this.connections.set(key, handle);
    this.evictOverflow();
    return handle;
  }

  release(handle: LspConnectionHandle): void {
    handle.refCount = Math.max(0, handle.refCount - 1);
    handle.lastUsedAt = Date.now();
    this.evictOverflow();
  }

  private evictOverflow() {
    while (this.connections.size > this.maxPoolSize) {
      let oldest: LspConnectionHandle | undefined;
      for (const candidate of this.connections.values()) {
        if (candidate.refCount || (oldest && candidate.lastUsedAt >= oldest.lastUsedAt)) continue;
        oldest = candidate;
      }
      if (!oldest) return;
      this.connections.delete(keyFor(oldest.languageId, oldest.workspacePath));
      // An unrelated slow server must not delay acquiring the next lease.
      void this.shutdown(oldest, true);
    }
  }

  private async shutdown(handle: LspConnectionHandle, onlyIfIdle: boolean) {
    const { languageId, workspacePath } = handle;
    const key = keyFor(languageId, workspacePath);
    for (const relativePath of handle.activeDocuments) {
      if (this.connections.has(key)) return;
      try {
        await invoke('lsp_close_document', { workspacePath, languageId, relativePath });
      } catch { /* Already closed. */ }
    }
    if (this.connections.has(key)) return;
    try {
      await invoke('lsp_stop_server', { workspacePath, languageId, onlyIfIdle });
    } catch { /* The process may already have exited. */ }
  }

  private async closeMatching(workspace?: string) {
    const removed: LspConnectionHandle[] = [];
    for (const [key, handle] of this.connections) {
      if (workspace !== undefined && handle.workspacePath !== workspace) continue;
      this.connections.delete(key);
      removed.push(handle);
    }
    // Snapshot first. A workspace opened while shutdown is pending belongs to
    // the next generation and must keep its own leases.
    await Promise.all(removed.map(handle => this.shutdown(handle, false)));
  }

  closeWorkspace(workspacePath: string) { return this.closeMatching(workspacePath); }
  closeAll() { return this.closeMatching(); }
}

export const globalLspPool = /* @__PURE__ */ new GlobalLspConnectionPool();

export async function withLspPoolHandles<T>(
  workspacePath: string,
  languageIds: Iterable<string>,
  run: () => Promise<T>,
): Promise<T> {
  const handles: LspConnectionHandle[] = [];
  try {
    for (const id of new Set(languageIds)) {
      if (id) handles.push(await globalLspPool.acquire(id, workspacePath));
    }
    return await run();
  } finally {
    for (const handle of handles) globalLspPool.release(handle);
  }
}
