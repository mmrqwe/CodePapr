import { invoke } from '@tauri-apps/api/core';
import { upsertRecentWorkspace } from '../store/internals/recentWorkspaces';
import { normalizeRecentWorkspaces } from '../store/internals/settingsNormalizer';
import type { Lang, WorkspaceEntry } from '../store/internals/types';

export type RecentWorkspaceEdit =
  | { kind: 'open' | 'remove'; path: string }
  | { kind: 'pin'; path: string; pinned: boolean };

let pending = Promise.resolve();

/** Keep recent-project edits separate from settings and return only the
 *  committed list. Other fields in this response can be stale or redacted. */
export function updateRecentWorkspaces(
  current: () => WorkspaceEntry[],
  change: RecentWorkspaceEdit,
): Promise<WorkspaceEntry[]> {
  const saved = pending.then(async () => {
    const entries = current();
    const next = change.kind === 'open'
      ? upsertRecentWorkspace(entries, change.path)
      : change.kind === 'pin'
        ? entries.map(entry => entry.path === change.path ? { ...entry, pinned: change.pinned } : entry)
        : entries.filter(entry => entry.path !== change.path);
    const result = await (change.kind === 'open'
      ? invoke<{ settingsJson?: string }>('note_recent_workspace', { path: change.path })
      : invoke<{ settingsJson?: string }>('set_recent_workspaces', {
          change, workspacesJson: JSON.stringify(next),
        }));
    if (result?.settingsJson == null) return next;
    const list = JSON.parse(result.settingsJson)?.recentWorkspaces;
    if (!Array.isArray(list)) throw new Error('Invalid recent projects response');
    return normalizeRecentWorkspaces(list);
  });
  pending = saved.then(() => undefined, () => undefined);
  return saved;
}

export async function flushRecentWorkspaceSaves(): Promise<void> {
  for (;;) {
    const current = pending;
    await current;
    if (current === pending) return;
  }
}

export function recentWorkspaceError(lang: Lang | undefined, path: string, error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return lang === 'en' ? `Could not update recent projects for ${path}. ${detail}`
    : lang === 'zh-TW' ? `無法更新最近專案「${path}」。${detail}`
      : `无法更新最近项目「${path}」。${detail}`;
}
