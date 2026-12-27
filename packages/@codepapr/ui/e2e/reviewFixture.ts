import type { Page } from '@playwright/test';
import { expect } from './fixtures';
import { tauriMockInitScript } from './tauriMock';

export async function openReview(page: Page, pauseSessionLoad = false, checkpoints: 'ready' | 'defer' | 'fail' = 'ready') {
  await page.setViewportSize({ width: 1000, height: 680 });
  await page.addInitScript(`${tauriMockInitScript}
    (() => {
      const mock = window.__CODEPAPR_E2E__;
      const responses = {
        ensure_default_project: { path: '/fixture/reset' },
        load_app_settings: { settingsJson: JSON.stringify({
          lang: 'en', apiMode: 'local', model: 'fixture', themeMode: 'light', followSystem: false,
        }) },
        load_sessions: { sessionsJson: JSON.stringify([{ id: 's', name: 'File review', createdAt: 1, updatedAt: 2 }]) },
        load_session_messages: { messagesJson: JSON.stringify([
          { id: 'user', role: 'user', content: 'Review this file', timestamp: 1000, attachedFiles: [{name: 'old.md', size: 3}] },
          { id: 'response', role: 'assistant', content: 'Review completed.', timestamp: 2000 },
        ]), revision: 'a'.repeat(64) },
        save_message_batch: { revision: 'b'.repeat(64) },
        load_archived_sessions: { sessionsJson: '[]' },
        aggregate_session_runtime: { runtimeJson: '{}' },
        snapshot_ensure: { ready: true }, snapshot_list: [],
        git_branch_list: [], git_log: [],
        git_status: { available: true, isRepo: true, branch: 'main', entries: [
          { path: '[a].ts', indexStatus: '', worktreeStatus: 'M', isUntracked: false },
          { path: 'draft.md', indexStatus: '?', worktreeStatus: '?', isUntracked: true },
        ] },
        git_diff: { available: true, stat: '[a].ts', diff: '@@ -1 +1 @@\\n-old\\n+new', truncated: false,
          files: [{ path: '[a].ts', oldPath: null, status: 'M', additions: 1, deletions: 1 }],
        },
        load_checkpoint_records: [{ id: 1, label: 'checkpoint #1', sessionId: 's', messageId: 'user', sha: 'source' }],
        list_workspace_files: { entries: [], root: '', truncated: false },
        list_background_processes: [], scan_workspace_apps: [],
      };
      for (const [key, value] of Object.entries(responses)) mock.setHandler(key, () => value);
      mock.setHandler('load_all_project_meta', () => ({ metaJson: JSON.stringify({
        active_session_id: 's', pending_restore_undos: sessionStorage.getItem('test-restore-history') || '[]',
      }) }));
      mock.setHandler('save_project_meta', ({ key, value }) => {
        if (key === 'pending_restore_undos') sessionStorage.setItem('test-restore-history', value);
      });
      if ('${checkpoints}' === 'defer') mock.setHandler('load_checkpoint_records', async () => {
        document.body.dataset.checkpointsPending = 'true';
        await new Promise(resolve => window.addEventListener('open-checkpoints', resolve, { once: true }));
        delete document.body.dataset.checkpointsPending;
        return responses.load_checkpoint_records;
      });
      if ('${checkpoints}' === 'fail') {
        let attempts = 0;
        mock.setHandler('load_checkpoint_records', () => {
          if (++attempts <= 3) throw Error('History temporarily unavailable');
          return responses.load_checkpoint_records;
        });
      }
      if (${pauseSessionLoad}) mock.setHandler('load_sessions', async () => {
        document.body.dataset.sessionPending = 'true';
        await new Promise(resolve => window.addEventListener('open-session', resolve, { once: true }));
        delete document.body.dataset.sessionPending;
        return responses.load_sessions;
      });
      mock.setHandler('restore_plan', ({ targetSha }) => ({
        targetSha, targetLabel: 'checkpoint #1', workspaceState: targetSha + '-preview',
        filesToRestore: [{ path: 'edited.ts', status: 'M', additions: 1, deletions: 4 },
                         { path: 'gone.ts', status: 'D', additions: 0, deletions: 3 }],
        filesToDelete: ['gone.ts'], untrackedToDelete: ['new/中文.txt'], dirtyOverwritten: 1,
      }));
      mock.setHandler('restore_execute', ({ targetSha, expectedWorkspaceState }) => {
        if (targetSha !== 'source' || expectedWorkspaceState !== 'source-preview') throw Error('wrong restore');
        return { ok: true, filesRestored: 3, filesDeleted: 2, backupSha: 'backup', backupRef: 'ref' };
      });
      mock.setHandler('restore_undo', ({ expectedBackupSha, expectedWorkspaceState }) => {
        if (expectedBackupSha !== 'backup' || expectedWorkspaceState !== 'backup-preview') throw Error('wrong undo');
      });
    })();`);
  await page.goto('/');
  if (pauseSessionLoad) {
    await expect(page.locator('body')).toHaveAttribute('data-session-pending', 'true');
    await expect(page.getByRole('button', { name: /New Session/ })).toBeDisabled();
    await expect(page.locator('textarea:enabled')).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: 'Loading project' })).toBeVisible();
    await page.evaluate(() => { window.dispatchEvent(new Event('open-session')); });
  }
  await expect(page.locator('[data-window-item][data-message-id="response"]')).toBeInViewport();
}
