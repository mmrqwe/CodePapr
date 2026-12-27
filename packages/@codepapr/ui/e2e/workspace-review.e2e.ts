import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { openReview } from './reviewFixture';

test('Git discard previews the exact host paths, fails closed and refreshes a changed plan', async ({ page }) => {
  await openReview(page);
  await page.evaluate(() => {
    let revision = 0;
    const mock = window.__CODEPAPR_E2E__;
    mock.setHandler('git_restore_files_plan', () => ({
      workspaceState: 'preview-' + ++revision, filesToRestore: ['[a].ts'], filesToDelete: [],
    }));
    mock.setHandler('git_restore_files', (args: { expectedWorkspaceState: string; pathspecs: string[] }) => {
      if (JSON.stringify(args.pathspecs) !== '["[a].ts"]') throw Error('changed file selection');
      if (args.expectedWorkspaceState === 'preview-2') {
        return { ok: false, message: 'SNAPSHOT_WORKSPACE_CHANGED', backupRef: null };
      }
      if (args.expectedWorkspaceState !== 'preview-3') throw Error('stale plan was reused');
      return { ok: true, message: 'ok', backupRef: 'c'.repeat(40) };
    });
  });
  await page.getByRole('button', { name: 'Git Delta' }).click();
  await page.getByRole('button', { name: /\[a\]\.ts.*Expand/ }).click();
  const open = page.getByRole('button', { name: 'Discard file', exact: true }).first();
  await open.click();
  const dialog = page.getByRole('dialog', { name: 'Discard this file?' });
  await expect(dialog).toBeFocused();
  await expect(dialog).toContainText('[a].ts');
  await expect(dialog).not.toContainText('draft.md');
  await page.keyboard.press('Escape');
  await expect(open).toBeFocused();
  await page.keyboard.press('Enter');
  const confirm = dialog.getByRole('button', { name: 'Discard file' });
  await confirm.click();
  await expect(dialog.getByRole('alert')).toContainText('Files changed');
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('button', { name: 'Retry' }).click();
  await expect(confirm).toBeEnabled();
  await expect(dialog).toBeFocused();
  await confirm.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Undo rollback' })).toBeVisible();
});

async function openHistory(page: Page, mode: 'log' | 'files' | 'normal' = 'normal') {
  await openReview(page);
  await page.getByRole('button', { name: 'Git Delta' }).click();
  await page.evaluate((mode) => {
    const mock = window.__CODEPAPR_E2E__;
    let historyReads = 0;
    let fileReads = 0;
    const sha = 'c'.repeat(40);
    mock.setHandler('git_log', () => {
      if (mode === 'log' && historyReads++ === 0) throw Error('History temporarily offline');
      return [{ sha, shortHash: 'ccccccc', author: 'Test', timestamp: 1000,
        message: 'Refine components', refs: [], isHead: true }];
    });
    mock.setHandler('snapshot_changed_files', () => {
      if (mode === 'files' && fileReads++ === 0) throw Error('Commit unavailable');
      return { sha, parentSha: null, totalAdditions: 123, totalDeletions: 0,
        files: Array.from({ length: 123 }, (_, i) => ({
          path: 'components/view-' + i + '.ts', status: 'A', additions: 1, deletions: 0,
        })) };
    });
  }, mode);
  const panel = page.getByRole('button', { name: 'Git Delta' }).locator('xpath=ancestor::section[1]');
  await panel.getByRole('button', { name: 'Refresh' }).click();
  await panel.getByRole('tab', { name: 'History' }).click();
  return panel;
}

test('keyboard selection and expansion are independent and large commit details are paged', async ({ page }) => {
  const panel = await openHistory(page);
  const toggle = panel.getByRole('button', { name: /Refine components/ });
  const select = panel.getByRole('button', { name: 'Set as reset target', exact: true });
  await select.focus();
  await page.keyboard.press('Enter');
  const selected = panel.getByRole('button', { name: '✓ Reset target', exact: true });
  await expect(selected).toBeFocused();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.press('Space');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const rows = panel.locator('[title^="components/view-"]');
  await expect(rows).toHaveCount(60);
  await expect(panel.getByRole('button', { name: 'Compare with previous' })).toBeDisabled();
  const more = panel.getByRole('button', { name: /Load more/ });
  await more.click();
  await expect(rows).toHaveCount(120);
  await more.click();
  await expect(rows).toHaveCount(123);
  await expect(more).toHaveCount(0);
  await expect(panel.getByTitle('components/view-122.ts')).toBeVisible();
  await expect(selected).toHaveAttribute('aria-pressed', 'true');
});

test('one failed history read leaves local changes accessible and supports retry', async ({ page }) => {
  const panel = await openHistory(page, 'log');
  await expect(panel.getByText(/History temporarily offline/)).toBeVisible();
  await panel.getByRole('tab', { name: 'Changes' }).click();
  await expect(panel.getByRole('button', { name: /\[a\]\.ts.*Expand/ })).toBeEnabled();
  await panel.getByRole('tab', { name: 'History' }).click();
  await panel.getByRole('button', { name: 'Retry' }).click();
  await expect(panel.getByRole('button', { name: /Refine components/ })).toBeVisible();
  await expect(panel.getByText(/History temporarily offline/)).toHaveCount(0);
});

test('a failed commit file lookup can be retried without enabling an unknown parent', async ({ page }) => {
  const panel = await openHistory(page, 'files');
  await panel.getByRole('button', { name: /Refine components/ }).click();
  await expect(panel.getByText(/Commit unavailable/)).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Compare with previous' })).toBeDisabled();
  await panel.getByRole('button', { name: 'Retry' }).click();
  await expect(panel.getByTitle('components/view-0.ts')).toBeVisible();
});

test('a Git refresh cannot add a late file to a commit already being drafted', async ({ page }) => {
  await openReview(page);
  const toggle = page.getByRole('button', { name: 'Git Delta' });
  await toggle.click();
  const panel = toggle.locator('xpath=ancestor::section[1]');
  const input = panel.locator('textarea');
  await input.fill('Commit reviewed files');
  await page.evaluate(() => {
    window.__CODEPAPR_E2E__.setHandler('git_status', () => ({
      available: true, isRepo: true, branch: 'main',
      entries: [
        { path: '[a].ts', indexStatus: '', worktreeStatus: 'M', isUntracked: false },
        { path: 'draft.md', indexStatus: '?', worktreeStatus: '?', isUntracked: true },
        { path: 'generated/draft.md', indexStatus: '?', worktreeStatus: '?', isUntracked: true },
      ],
    }));
    window.__CODEPAPR_E2E__.setHandler('git_commit', ({ pathspecs }) => {
      document.body.dataset.commitPaths = JSON.stringify(pathspecs);
      return { ok: true, message: 'ok', backupRef: null };
    });
  });
  await panel.getByRole('button', { name: 'Refresh' }).click();
  const late = panel.getByRole('checkbox', { name: /generated\/draft/ });
  await expect(late).toBeVisible();
  await expect(late).not.toBeChecked();
  await panel.getByRole('button', { name: /Commit Selected \(2\)/ }).click();
  await expect(page.locator('body')).toHaveAttribute('data-commit-paths', '["[a].ts","draft.md"]');
});

test('compact Git tabs preserve the draft and scroll position without overlapping the refresh button', async ({ page }) => {
  await openReview(page);
  await page.setViewportSize({ width: 760, height: 410 });
  const toggle = page.getByRole('button', { name: 'Git Delta' });
  await toggle.click();
  const panel = toggle.locator('xpath=ancestor::section[1]');
  const refresh = panel.getByRole('button', { name: 'Refresh', exact: true });
  const right = await toggle.evaluate(node => Math.max(...Array.from(node.children, child => child.getBoundingClientRect().right)));
  expect(right).toBeLessThanOrEqual(await refresh.evaluate(node => node.getBoundingClientRect().left));
  const tabs = panel.getByRole('tablist');
  const changes = tabs.getByRole('tab', { name: 'Changes' });
  await expect(changes).toHaveAttribute('aria-selected', 'true');
  const message = panel.locator('textarea');
  await expect(message).toBeInViewport();
  await message.fill('Saved local draft');
  const box = panel.getByRole('checkbox', { name: /draft.md/ });
  await box.uncheck();
  const content = panel.getByRole('tabpanel');
  const origin = await content.evaluate(node => node.scrollTop);
  expect(origin).toBeGreaterThan(0);
  await changes.press('End');
  const branch = tabs.getByRole('tab', { name: 'Branch' });
  await expect(branch).toBeFocused();
  await expect(panel.getByRole('textbox', { name: /branch/i })).toBeVisible();
  await branch.press('ArrowLeft');
  const history = tabs.getByRole('tab', { name: 'History' });
  await expect(history).toBeFocused();
  await expect(content).toContainText('No commit history yet.');
  await history.press('Home');
  await expect(changes).toBeFocused();
  expect(await content.evaluate(node => node.scrollTop)).toBe(origin);
  await expect(message).toHaveValue('Saved local draft');
  await expect(box).not.toBeChecked();
});

test('a full page of same-name files scrolls inside Git without moving the desktop', async ({ page }) => {
  await openReview(page);
  await page.setViewportSize({ width: 1100, height: 700 });
  const toggle = page.getByRole('button', { name: 'Git Delta' });
  await toggle.click();
  await page.evaluate(() => {
    window.__CODEPAPR_E2E__.setHandler('git_status', () => ({
      available: true, isRepo: true, branch: 'feature/extra-long-name',
      entries: Array.from({ length: 24 }, (_, i) => ({
        path: 'packages/components/module-' + i + '/src/index.ts',
        indexStatus: '', worktreeStatus: 'M', isUntracked: false,
      })),
    }));
  });
  const panel = toggle.locator('xpath=ancestor::section[1]');
  await panel.getByRole('button', { name: 'Refresh' }).click();
  await expect(panel.getByRole('checkbox')).toHaveCount(24);
  const end = panel.getByRole('button', { name: /index\.ts.*module-23.*Expand/ });
  await end.evaluate(node => node.scrollIntoView({ block: 'start' }));
  const desktop = await page.evaluate(() => ({
    y: window.scrollY, overflow: document.documentElement.scrollHeight - window.innerHeight,
  }));
  expect(desktop).toEqual({ y: 0, overflow: 0 });
  await expect(toggle).toBeInViewport();
  await end.click();
  await expect(panel.getByText('packages/components/module-23/src/index.ts', { exact: true })).toBeVisible();
});
