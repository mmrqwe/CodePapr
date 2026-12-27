// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

import { WorkspaceGitPanel } from './WorkspaceGitPanel';
import { useAgentStore } from '../store/agentStore';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

async function flushEffects(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function click(element: Element | null): void {
  if (!element) {
    throw new Error('Expected element to exist.');
  }

  act(() => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('WorkspaceGitPanel', () => {
  let container: HTMLDivElement;
  const openTab = async (name: string) => {
    const tab = Array.from(container.querySelectorAll('[role="tab"]')).find(item => item.textContent === name);
    click(tab ?? null);
    await flushEffects();
    expect(tab?.getAttribute('aria-selected')).toBe('true');
  };
  let root: Root;

  beforeEach(() => {
    let gitState: 'initial' | 'committed' = 'initial';
    let currentBranch = 'main';

    invokeMock.mockReset();
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      // New Tauri commands (replacing git CLI)
      if (command === 'git_status') {
        return {
          available: true,
          isRepo: true,
          branch: currentBranch,
          headShort: 'aaaaaaa',
          entries: gitState === 'initial'
            ? [
                { path: 'README.md', oldPath: null, indexStatus: ' ', worktreeStatus: 'M', isUntracked: false },
                { path: 'src/app.ts', oldPath: null, indexStatus: 'M', worktreeStatus: ' ', isUntracked: false },
                { path: '.CodePapr/project.sqlite', oldPath: null, indexStatus: ' ', worktreeStatus: 'M', isUntracked: false },
                { path: 'nested/', oldPath: null, indexStatus: '?', worktreeStatus: '?', isUntracked: true },
              ]
            : [],
          message: null,
        };
      }

      if (command === 'git_log') {
        return [
          {
            sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            shortHash: 'aaaaaaa',
            author: 'Alice',
            email: 'alice@test',
            timestamp: Math.floor(Date.now() / 1000) - 3600,
            message: 'Improve parser',
            refs: [`HEAD -> ${currentBranch}`],
            isHead: true,
          },
          {
            sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            shortHash: 'bbbbbbb',
            author: 'Bob',
            email: 'bob@test',
            timestamp: Math.floor(Date.now() / 1000) - 7200,
            message: 'Baseline commit',
            refs: ['origin/main'],
            isHead: false,
          },
          {
            sha: 'cccccccccccccccccccccccccccccccccccccccc',
            shortHash: 'ccccccc',
            author: 'CodePapr',
            email: 'codepapr@test',
            timestamp: Math.floor(Date.now() / 1000) - 10800,
            message: 'codepapr:baseline',
            refs: [],
            isHead: false,
          },
        ];
      }

      if (command === 'snapshot_changed_files') {
        const sha = String(args?.sha ?? 'aaaaaaaa');
        let parentSha: string | null = null;
        if (sha.startsWith('aaaa')) {
          parentSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
        } else if (sha.startsWith('bbbb')) {
          parentSha = 'cccccccccccccccccccccccccccccccccccccccc';
        }
        return {
          sha,
          parentSha,
          files: [],
          totalAdditions: 0,
          totalDeletions: 0,
        };
      }

      if (command === 'restore_execute') {
        currentBranch = 'main';
        gitState = 'committed';
        return {
          ok: true,
          filesRestored: 2,
          filesDeleted: 0,
          backupRef: 'refs/codepapr-backup-before-reset',
          backupSha: 'backup-sha-001',
          error: null,
        };
      }

      if (command === 'restore_plan') {
        return {
          targetSha: String(args?.targetSha ?? 'aaaaaaaa'),
          targetLabel: 'checkpoint',
          workspaceState: 'preview-state',
          targetFileCount: 2,
          filesToRestore: [
            { path: 'README.md', oldPath: null, status: 'M', additions: 1, deletions: 0 },
          ],
          filesToDelete: [],
          filesUnchanged: 0,
        };
      }

      if (command === 'git_restore_files_plan') {
        return { workspaceState: 'confirmed', filesToRestore: ['README.md'], filesToDelete: [] };
      }

      if (command === 'restore_undo') {
        gitState = 'initial';
        return undefined;
      }

      if (command === 'snapshot_ensure') {
        return { ready: true, createdRepo: false, headSha: 'aaaaaaaa', error: null };
      }

      if (command === 'git_restore_files' || command === 'git_stage' || command === 'git_commit') {
        if (command === 'git_restore_files' || command === 'git_commit') {
          gitState = 'committed';
        }
        return {
          ok: true,
          action: command === 'git_restore_files' ? 'restore' : 'stage',
          message: 'ok',
          backupRef: command === 'git_restore_files' ? 'restore-backup-sha' : null,
        };
      }

      if (command === 'git_branch_checkout') {
        currentBranch = (args?.branchName as string) ?? currentBranch;
        return { ok: true, action: 'branch_checkout', message: `切换到 ${currentBranch}` };
      }

      if (command === 'git_branch_list') {
        return [
          {
            name: currentBranch,
            isCurrent: true,
            isRemote: false,
            targetSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          },
          {
            name: 'feature/sandbox',
            isCurrent: false,
            isRemote: false,
            targetSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          },
        ];
      }

      if (command === 'git_diff') {
        return {
          available: true,
          stat: ' README.md | 1 +\n',
          diff: ['diff --git a/README.md b/README.md', '@@ -1 +1 @@', '-old', '+new'].join('\n'),
          truncated: false,
          files: [],
          message: null,
        };
      }

      // Legacy git CLI commands via run_workspace_command
      if (command !== 'run_workspace_command') {
        throw new Error(`Unexpected command: ${command}`);
      }

      const gitArgs = (args?.args as string[]) ?? [];
      if (gitArgs[0] === 'rev-parse') {
        return {
          command: 'git',
          args: gitArgs,
          status: 0,
          stdout: '/workspace\n',
          stderr: '',
          timedOut: false,
        };
      }

      if (gitArgs[0] === 'status') {
        const stdout =
          gitState === 'initial'
            ? [
                `## ${currentBranch}`,
                ' M README.md',
                'M  src/app.ts',
                ' M .CodePapr/project.sqlite',
                '?? nested/',
              ].join('\n')
            : `## ${currentBranch}`;

        return {
          command: 'git',
          args: gitArgs,
          status: 0,
          stdout,
          stderr: '',
          timedOut: false,
        };
      }

      if (gitArgs[0] === 'log') {
        return {
          command: 'git',
          args: gitArgs,
          status: 0,
          stdout: [
            `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\x1faaaaaaa\x1f2026-06-01T12:34:56Z\x1fAlice\x1fHEAD -> ${currentBranch}\x1fImprove parser`,
            'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\x1fbbbbbbb\x1f2026-05-31T08:00:00Z\x1fBob\x1forigin/main\x1fBaseline commit',
          ].join('\x1e').concat('\x1e'),
          stderr: '',
          timedOut: false,
        };
      }

      if (gitArgs[0] === 'diff') {
        return {
          command: 'git',
          args: gitArgs,
          status: 0,
          stdout: gitArgs.includes('--stat')
            ? ' README.md | 1 +\n'
            : ['diff --git a/README.md b/README.md', '@@ -1 +1 @@', '-old', '+new'].join('\n'),
          stderr: '',
          timedOut: false,
        };
      }

      if (gitArgs[0] === 'add') {
        return {
          command: 'git',
          args: gitArgs,
          status: 0,
          stdout: '',
          stderr: '',
          timedOut: false,
        };
      }

      if (gitArgs[0] === 'switch') {
        if (gitArgs[1] === '-c') {
          currentBranch = gitArgs[2] ?? currentBranch;
          return {
            command: 'git',
            args: gitArgs,
            status: 0,
            stdout: `Switched to a new branch '${currentBranch}'\n`,
            stderr: '',
            timedOut: false,
          };
        }

        return {
          command: 'git',
          args: gitArgs,
          status: 128,
          stdout: '',
          stderr: `fatal: invalid reference: ${gitArgs[1] ?? ''}`,
          timedOut: false,
        };
      }

      if (gitArgs[0] === 'checkout') {
        if (gitArgs[1] === '-b') {
          currentBranch = gitArgs[2] ?? currentBranch;
          return {
            command: 'git',
            args: gitArgs,
            status: 0,
            stdout: `Switched to a new branch '${currentBranch}'\n`,
            stderr: '',
            timedOut: false,
          };
        }

        return {
          command: 'git',
          args: gitArgs,
          status: 128,
          stdout: '',
          stderr: `error: pathspec '${gitArgs[1] ?? ''}' did not match any file(s) known to git`,
          timedOut: false,
        };
      }

      if (gitArgs[0] === 'branch') {
        return {
          command: 'git',
          args: gitArgs,
          status: 0,
          stdout: '',
          stderr: '',
          timedOut: false,
        };
      }

      if (gitArgs[0] === 'stash') {
        if (gitArgs[1] === 'push') {
          return {
            command: 'git',
            args: gitArgs,
            status: 0,
            stdout: 'Saved working directory and index state\n',
            stderr: '',
            timedOut: false,
          };
        }

        if (gitArgs[1] === 'list') {
          return {
            command: 'git',
            args: gitArgs,
            status: 0,
            stdout: 'stash@{0}\x1fCodePapr safety snapshot\n',
            stderr: '',
            timedOut: false,
          };
        }
      }

      if (gitArgs[0] === 'restore') {
        gitState = 'committed';
        return {
          command: 'git',
          args: gitArgs,
          status: 0,
          stdout: '',
          stderr: '',
          timedOut: false,
        };
      }

      if (gitArgs[0] === 'reset') {
        if (gitArgs[1] === '--hard') {
          gitState = 'committed';
        }
        return {
          command: 'git',
          args: gitArgs,
          status: 0,
          stdout: '',
          stderr: '',
          timedOut: false,
        };
      }

      if (gitArgs[0] === 'rm') {
        return {
          command: 'git',
          args: gitArgs,
          status: 0,
          stdout: '',
          stderr: '',
          timedOut: false,
        };
      }

      if (gitArgs[0] === 'commit') {
        gitState = 'committed';
        return {
          command: 'git',
          args: gitArgs,
          status: 0,
          stdout: '[main abc123] test commit\n',
          stderr: '',
          timedOut: false,
        };
      }

      throw new Error(`Unexpected git args: ${gitArgs.join(' ')}`);
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('shows a single Changes list (no staged/unstaged split) and expands inline diff without selecting in the main workbench', async () => {
    const onSelectPath = vi.fn();
    const onSelectGitFile = vi.fn();

    await act(async () => {
      root.render(
        <WorkspaceGitPanel
          workspacePath="/workspace"
          lang="en"
          selectedPath={null}
          selectedGitFile={null}
          onSelectPath={onSelectPath}
          onSelectGitFile={onSelectGitFile}
        />
      );
    });

    click(container.querySelector('button[aria-label="Git Delta"]'));
    await flushEffects();

    // 方案 A：UI 不再展示 "Unstaged: N" / "Staged: M" 两个分区。
    expect(container.textContent).not.toContain('Unstaged: ');
    expect(container.textContent).not.toContain('Staged: ');
    // 取而代之的是单一的 "Changes" 区与 "X of Y selected" 计数。
    expect(container.textContent).toContain('Changes');
    expect(container.textContent).toContain('2 of 2 selected');
    expect(container.textContent).toContain('app.ts');
    expect(container.textContent).toContain('README.md');
    // 内部状态文件、噪声文件、目录条目仍被过滤。
    expect(container.textContent).not.toContain('src/app.ts');
    expect(container.textContent).not.toContain('/workspace');
    expect(container.textContent).not.toContain('.CodePapr/project.sqlite');
    expect(container.textContent).not.toContain('nested/');

    // 点击 README.md 行应展开 inline diff 而不是切换主工作区文件。
    const readmeRow = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('README.md')
    );
    click(readmeRow ?? null);
    await flushEffects();

    expect(onSelectPath).not.toHaveBeenCalled();
    expect(onSelectGitFile).not.toHaveBeenCalled();
    // 旧 UI 的 "Stage File" 按钮已不再存在。
    expect(container.textContent).not.toContain('Stage File');
    // 但 inline diff 应已展开（出现 "Open File" 与 "Copy" 操作行）。
    expect(container.textContent).toContain('Open File');

    // 收起面板。
    click(container.querySelector('button[aria-label="Git Delta"]'));
    await flushEffects();

    expect(container.textContent).not.toContain('Local Commit');
  });

  it('N15：inline diff 的「Diff in editor」入口打通主编辑器并排 Diff（MonacoDiffEditor）', async () => {
    const onSelectPath = vi.fn();
    const onSelectGitFile = vi.fn();

    await act(async () => {
      root.render(
        <WorkspaceGitPanel
          workspacePath="/workspace"
          lang="en"
          selectedPath={null}
          selectedGitFile={null}
          onSelectPath={onSelectPath}
          onSelectGitFile={onSelectGitFile}
        />
      );
    });

    click(container.querySelector('button[aria-label="Git Delta"]'));
    await flushEffects();

    // 展开 README.md 的 inline diff
    click(
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('README.md')
      ) ?? null
    );
    await flushEffects();

    // N15：此前没有任何 UI 路径能触发非空 onSelectGitFile，
    // 主编辑器并排 Diff（MonacoDiffEditor）是死代码。
    const diffButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Diff in editor')
    );
    expect(diffButton).not.toBeNull();
    click(diffButton ?? null);
    await flushEffects();

    expect(onSelectGitFile).toHaveBeenCalledTimes(1);
    const selection = onSelectGitFile.mock.calls[0]?.[0];
    expect(selection?.path).toBe('README.md');
    expect(selection?.mode).toBe('unstaged');
    expect(onSelectPath).not.toHaveBeenCalled();
  });

  it('commits all changes by default (one-click) and supports deselecting a file', async () => {
    await act(async () => {
      root.render(
        <WorkspaceGitPanel
          workspacePath="/workspace"
          lang="en"
          selectedPath={null}
          selectedGitFile={null}
          onSelectGitFile={() => undefined}
        />
      );
    });

    click(container.querySelector('button[aria-label="Git Delta"]'));
    await flushEffects();

    // 默认全选 2 个文件。
    expect(container.textContent).toContain('2 of 2 selected');

    // 取消勾选 README.md。
    const checkboxes = Array.from(container.querySelectorAll('input[type="checkbox"]'));
    const readmeCheckbox = checkboxes.find(
      (cb) => cb.getAttribute('aria-label')?.includes('README.md')
    ) as HTMLInputElement | undefined;
    expect(readmeCheckbox).toBeDefined();
    act(() => {
      readmeCheckbox!.click();
    });
    await flushEffects();

    expect(container.textContent).toContain('1 of 2 selected');

    // 输入 commit message。
    const commitBox = container.querySelector('#workspace-git-commit-message') as HTMLTextAreaElement | null;
    expect(commitBox).not.toBeNull();
    act(() => {
      const setValue = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value'
      )?.set;
      setValue?.call(commitBox, 'test commit');
      commitBox!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushEffects();

    // 点击"Commit Selected (1)"。
    click(
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Commit Selected')
      ) ?? null
    );
    await flushEffects();
    await flushEffects();

    // 一键提交流程：git_commit（自动合并 stage + commit）。
    expect(
      invokeMock.mock.calls.some(
        ([command, payload]) =>
          command === 'git_commit' &&
          payload?.message === 'test commit' &&
          Array.isArray(payload?.pathspecs) &&
          payload.pathspecs.includes('src/app.ts')
      )
    ).toBe(true);

    // README.md 被取消勾选，不在 pathspecs 中。
    expect(
      invokeMock.mock.calls.some(
        ([command, payload]) =>
          command === 'git_commit' &&
          Array.isArray(payload?.pathspecs) &&
          !payload.pathspecs.includes('README.md')
      )
    ).toBe(true);

    expect(
      invokeMock.mock.calls.some(
        ([command, payload]) =>
          command === 'git_commit' &&
          payload?.message === 'test commit'
      )
    ).toBe(true);
    expect(container.textContent).toContain('There are no uncommitted changes right now.');
  });

  it('N17：>24 个改动文件时提交集与可见选择集一致（隐藏文件不被强制提交）', async () => {
    // 30 个改动文件：列表只显示前 24 个（必须在 render 前覆盖 mock，
    // git status 在组件挂载时加载）
    const baseImpl = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'git_status') {
        return {
          available: true,
          isRepo: true,
          branch: 'main',
          headShort: 'aaaaaaa',
          entries: Array.from({ length: 30 }, (_, i) => ({
            path: `src/file-${String(i + 1).padStart(2, '0')}.ts`,
            oldPath: null,
            indexStatus: ' ',
            worktreeStatus: 'M',
            isUntracked: false,
          })),
          message: null,
        };
      }
      return await baseImpl(command, args);
    });

    await act(async () => {
      root.render(
        <WorkspaceGitPanel
          workspacePath="/workspace"
          lang="en"
          selectedPath={null}
          selectedGitFile={null}
          onSelectGitFile={() => undefined}
        />
      );
    });

    click(container.querySelector('button[aria-label="Git Delta"]'));
    await flushEffects();

    // 选择集以可见列表为准
    expect(container.textContent).toContain('24 of 24 selected');
    expect(container.textContent).toContain('6 more changed file(s) are not shown');

    const commitBox = container.querySelector('#workspace-git-commit-message') as HTMLTextAreaElement | null;
    expect(commitBox).not.toBeNull();
    act(() => {
      const setValue = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value'
      )?.set;
      setValue?.call(commitBox, 'commit visible only');
      commitBox!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushEffects();

    click(
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Commit Selected')
      ) ?? null
    );
    await flushEffects();
    await flushEffects();

    const commitCall = invokeMock.mock.calls.find(
      ([command, payload]) =>
        command === 'git_commit' && payload?.message === 'commit visible only'
    );
    expect(commitCall).toBeDefined();
    const pathspecs = (commitCall?.[1] as { pathspecs?: string[] })?.pathspecs ?? [];
    expect(pathspecs).toHaveLength(24);
    expect(pathspecs.includes('src/file-01.ts')).toBe(true);
    expect(pathspecs.includes('src/file-24.ts')).toBe(true);
    // N17：第 25 个之后的文件不再被静默强制提交
    expect(pathspecs.includes('src/file-25.ts')).toBe(false);
    expect(pathspecs.includes('src/file-30.ts')).toBe(false);
  });

  it('committing a renamed file passes both old and new pathspecs (#11)', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'git_status') {
        return {
          available: true,
          isRepo: true,
          branch: 'main',
          headShort: 'aaaaaaa',
          entries: [
            {
              path: 'src/new-name.ts',
              oldPath: 'src/old-name.ts',
              indexStatus: 'R',
              worktreeStatus: ' ',
              isUntracked: false,
            },
          ],
          message: null,
        };
      }
      if (command === 'git_log') {
        return [];
      }
      if (command === 'git_branch_list') {
        return [];
      }
      if (command === 'git_commit') {
        return { ok: true, action: 'commit', message: '已创建提交 abc1234', backupRef: null };
      }
      throw new Error(`Unexpected command: ${command}`);
    });

    await act(async () => {
      root.render(
        <WorkspaceGitPanel
          workspacePath="/workspace"
          lang="en"
          selectedPath={null}
          selectedGitFile={null}
          onSelectGitFile={() => undefined}
        />
      );
    });
    await flushEffects();

    click(container.querySelector('button[aria-label="Git Delta"]'));
    await flushEffects();

    expect(container.textContent).toContain('new-name.ts');

    const commitBox = container.querySelector('#workspace-git-commit-message') as HTMLTextAreaElement | null;
    expect(commitBox).not.toBeNull();
    act(() => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setValue?.call(commitBox, 'rename commit');
      commitBox!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushEffects();

    click(
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Commit Selected')
      ) ?? null
    );
    await flushEffects();
    await flushEffects();

    const commitCall = invokeMock.mock.calls.find(
      ([command, payload]) => command === 'git_commit' && payload?.message === 'rename commit'
    );
    expect(commitCall).toBeDefined();
    // rename 必须同时传旧路径（提交删除）与新路径（提交新增），
    // 只传新路径会把旧文件残留进提交（重复而非改名）。
    const pathspecs = (commitCall?.[1] as { pathspecs?: string[] })?.pathspecs ?? [];
    expect(pathspecs).toEqual(['src/old-name.ts', 'src/new-name.ts']);
  });

  it('creates a sandbox branch from the selected commit and supports safe rollback', async () => {
    await act(async () => {
      root.render(
        <WorkspaceGitPanel
          workspacePath="/workspace"
          lang="en"
          selectedPath={null}
          selectedGitFile={null}
          onSelectGitFile={() => undefined}
        />
      );
    });

    click(container.querySelector('button[aria-label="Git Delta"]'));
    await flushEffects();

    await openTab('History');
    // 在新 UI 中，需要点击行内的"Set as reset target"按钮来选中提交（而不是直接点行头）。
    const resetTargetButton =
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Set as reset target')
      ) ?? null;
    expect(resetTargetButton).not.toBeNull();
    click(resetTargetButton);
    await flushEffects();

    await openTab('Branch');
    const branchInput = container.querySelector('input[type="text"]') as HTMLInputElement | null;
    expect(branchInput).not.toBeNull();
    act(() => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setValue?.call(branchInput, 'feature/sandbox');
      branchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushEffects();

    const versionBeforeCheckout = useAgentStore.getState().workspaceMutationVersion;
    click(
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Create / Switch')
      ) ?? null
    );
    await flushEffects();
    await flushEffects();

    expect(
      invokeMock.mock.calls.some(
        ([command, payload]) =>
          command === 'git_branch_checkout' &&
          payload?.branchName === 'feature/sandbox'
      )
    ).toBe(true);
    // #8：已选择提交时，新分支必须从该提交创建（startPoint 接线）
    expect(
      invokeMock.mock.calls.some(
        ([command, payload]) =>
          command === 'git_branch_checkout' &&
          payload?.branchName === 'feature/sandbox' &&
          payload?.startPoint === 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      )
    ).toBe(true);
    expect(container.textContent).toContain('feature/sandbox');

    // N4：分支切换改写磁盘文件，必须 bump mutation version 失效预览缓存。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expect(useAgentStore.getState().workspaceMutationVersion).toBeGreaterThan(versionBeforeCheckout);
    await openTab('History');

    click(
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Rollback to Selected')
      ) ?? null
    );
    await flushEffects();

    // N8：回退前先弹带预览的确认框（restore_plan），确认后才执行 restore_execute。
    expect(
      invokeMock.mock.calls.some(
        ([command, payload]) =>
          command === 'restore_plan' &&
          payload?.targetSha === 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      )
    ).toBe(true);
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'restore_execute')
    ).toBe(false);

    click(
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Confirm Restore')
      ) ?? null
    );
    await flushEffects();
    await flushEffects();

    expect(
      invokeMock.mock.calls.some(
        ([command, payload]) =>
          command === 'restore_execute' &&
          payload?.targetSha === 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      )
    ).toBe(true);

    // N8：备份存在时出现撤销入口，预览并确认后才调用 restore_undo，
    // 且携带回退时的备份 SHA 校验（防止 BACKUP_REF 被其它操作覆盖后误恢复）。
    const undoButton =
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Undo rollback')
      ) ?? null;
    expect(undoButton).not.toBeNull();
    click(undoButton);
    await flushEffects();
    expect(invokeMock.mock.calls.some(([command]) => command === 'restore_undo')).toBe(false);
    const confirmUndo = Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Confirm undo');
    expect(confirmUndo).toBeDefined();
    click(confirmUndo ?? null);
    await flushEffects();
    await flushEffects();

    expect(
      invokeMock.mock.calls.some(
        ([command, payload]) =>
          command === 'restore_undo' && payload?.expectedWorkspaceState === 'preview-state' && payload?.expectedBackupSha === 'backup-sha-001'
      )
    ).toBe(true);
  });

  it('creates a safety snapshot before discarding local changes', async () => {
    await act(async () => {
      root.render(
        <WorkspaceGitPanel
          workspacePath="/workspace"
          lang="en"
          selectedPath={null}
          selectedGitFile={null}
          onSelectGitFile={() => undefined}
        />
      );
    });

    click(container.querySelector('button[aria-label="Git Delta"]'));
    await flushEffects();

    const versionBefore = useAgentStore.getState().workspaceMutationVersion;
    click(
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Discard Local Changes')
      ) ?? null
    );
    await flushEffects();

    expect(container.textContent).toContain('Discard local changes?');
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'git_restore_files')
    ).toBe(false);

    click(
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent === 'Discard changes'
      ) ?? null
    );
    await flushEffects();
    await flushEffects();

    expect(
      invokeMock.mock.calls.some(
        ([command]) =>
          command === 'git_restore_files'
      )
    ).toBe(true);
    expect(container.textContent).toContain('There are no uncommitted changes right now.');

    const undoButton =
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Undo rollback')
      ) ?? null;
    expect(undoButton).not.toBeNull();
    click(undoButton);
    await flushEffects();
    expect(invokeMock.mock.calls.some(([command]) => command === 'restore_undo')).toBe(false);
    const confirmUndo = Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Confirm undo');
    expect(confirmUndo).toBeDefined();
    click(confirmUndo ?? null);
    await flushEffects();
    await flushEffects();

    expect(
      invokeMock.mock.calls.some(
        ([command, payload]) =>
          command === 'restore_undo' && payload?.expectedWorkspaceState === 'preview-state' && payload?.expectedBackupSha === 'restore-backup-sha'
      )
    ).toBe(true);

    // N4：restore 改写磁盘文件，必须 bump mutation version 失效预览缓存。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expect(useAgentStore.getState().workspaceMutationVersion).toBeGreaterThan(versionBefore);
  });

  it('exposes commit-comparison buttons that fire onOpenCommitReview with proper scope', async () => {
    const onOpenCommitReview = vi.fn();
    await act(async () => {
      root.render(
        <WorkspaceGitPanel
          workspacePath="/workspace"
          lang="en"
          selectedPath={null}
          selectedGitFile={null}
          onSelectGitFile={() => undefined}
          onOpenCommitReview={onOpenCommitReview}
        />
      );
    });

    click(container.querySelector('button[aria-label="Git Delta"]'));
    await flushEffects();

    await openTab('History');
    // 打开第一条提交的文件详情。
    const commitHeader = Array.from(container.querySelectorAll('button[aria-expanded]')).find((el) =>
      el.textContent?.includes('Improve parser')
    ) as HTMLElement | undefined;
    expect(commitHeader).toBeDefined();
    click(commitHeader ?? null);
    await flushEffects();
    await flushEffects();

    // 展开后应出现两个对比按钮。
    const compareWithCurrent = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Compare with current')
    );
    const compareWithParent = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Compare with previous')
    );
    expect(compareWithCurrent).toBeDefined();
    expect(compareWithParent).toBeDefined();

    click(compareWithCurrent ?? null);
    await flushEffects();
    expect(onOpenCommitReview).toHaveBeenCalledWith({
      baseRef: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      headRef: 'WORKTREE',
    });

    click(compareWithParent ?? null);
    await flushEffects();
    expect(onOpenCommitReview).toHaveBeenCalledWith({
      baseRef: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa~1',
      headRef: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    });
  });

  it('N14：工作区文件变更（mutation 版本递增）后自动刷新 git 状态', async () => {
    await act(async () => {
      root.render(
        <WorkspaceGitPanel
          workspacePath="/workspace"
          lang="en"
          selectedPath={null}
          selectedGitFile={null}
          onSelectGitFile={() => undefined}
          onOpenCommitReview={() => undefined}
        />
      );
    });
    await flushEffects();

    const callsBefore = invokeMock.mock.calls.filter(([command]) => command === 'git_status').length;
    expect(callsBefore).toBeGreaterThan(0);

    // 直接递增版本号（生产路径 noteWorkspaceMutation 上游带 150ms 防抖，
    // 测试中直接 set 避免 act 环境下的定时器 flush 时序干扰）。
    act(() => {
      useAgentStore.setState((state) => ({
        workspaceMutationVersion: state.workspaceMutationVersion + 1,
      }));
    });

    // 面板对版本变化做 400ms 防抖后触发刷新。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800));
    });

    const callsAfter = invokeMock.mock.calls.filter(([command]) => command === 'git_status').length;
    expect(callsAfter).toBeGreaterThan(callsBefore);
  });

  it('loads more changed files beyond the first page', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'git_status') {
        return {
          available: true,
          isRepo: true,
          branch: 'main',
          headShort: 'aaaaaaa',
          entries: Array.from({ length: 26 }, (_, index) => ({
            path: `src/file-${String(index + 1).padStart(2, '0')}.ts`,
            oldPath: null,
            indexStatus: ' ',
            worktreeStatus: 'M',
            isUntracked: false,
          })),
          message: null,
        };
      }
      if (command === 'git_log') return [];
      if (command === 'git_branch_list') return [];
      throw new Error(`Unexpected command: ${command}`);
    });

    await act(async () => {
      root.render(
        <WorkspaceGitPanel
          workspacePath="/workspace"
          lang="en"
          selectedPath={null}
          selectedGitFile={null}
          onSelectGitFile={() => undefined}
        />
      );
    });

    click(container.querySelector('button[aria-label="Git Delta"]'));
    await flushEffects();

    expect(container.textContent).toContain('24 of 24 selected');
    expect(container.textContent).toContain('file-01.ts');
    expect(container.textContent).not.toContain('file-25.ts');

    click(
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Load more')
      ) ?? null
    );
    await flushEffects();

    expect(container.textContent).toContain('26 of 26 selected');
    expect(container.textContent).toContain('file-25.ts');
  });

  it('discards a single file after confirmation', async () => {
    await act(async () => {
      root.render(
        <WorkspaceGitPanel
          workspacePath="/workspace"
          lang="en"
          selectedPath={null}
          selectedGitFile={null}
          onSelectGitFile={() => undefined}
        />
      );
    });

    click(container.querySelector('button[aria-label="Git Delta"]'));
    await flushEffects();

    click(
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('README.md')
      ) ?? null
    );
    await flushEffects();

    click(
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent === 'Discard file'
      ) ?? null
    );
    await flushEffects();

    expect(container.textContent).toContain('Discard this file?');
    click(
      Array.from(container.querySelectorAll('[role="dialog"] button')).find(
        (button) => button.textContent === 'Discard file'
      ) ?? null
    );
    await flushEffects();
    await flushEffects();

    expect(
      invokeMock.mock.calls.some(
        ([command, payload]) =>
          command === 'git_restore_files' &&
          Array.isArray(payload?.pathspecs) &&
          payload.pathspecs.includes('README.md') && payload.expectedWorkspaceState === 'confirmed'
      )
    ).toBe(true);
  });

  it('switches an existing branch from the dropdown', async () => {
    await act(async () => {
      root.render(
        <WorkspaceGitPanel
          workspacePath="/workspace"
          lang="en"
          selectedPath={null}
          selectedGitFile={null}
          onSelectGitFile={() => undefined}
        />
      );
    });

    click(container.querySelector('button[aria-label="Git Delta"]'));
    await flushEffects();

    await openTab('Branch');
    const select = container.querySelector('select[aria-label="Current branch"]') as HTMLSelectElement | null;
    expect(select).not.toBeNull();
    expect(Array.from(select!.options).map((option) => option.value)).toEqual([
      'main',
      'feature/sandbox',
    ]);

    act(() => {
      select!.value = 'feature/sandbox';
      select!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flushEffects();
    await flushEffects();

    expect(
      invokeMock.mock.calls.some(
        ([command, payload]) =>
          command === 'git_branch_checkout' &&
          payload?.branchName === 'feature/sandbox' &&
          payload?.createIfMissing === false
      )
    ).toBe(true);
  });

  it('disables restore for the empty codepapr:baseline commit', async () => {
    await act(async () => {
      root.render(
        <WorkspaceGitPanel
          workspacePath="/workspace"
          lang="en"
          selectedPath={null}
          selectedGitFile={null}
          onSelectGitFile={() => undefined}
        />
      );
    });

    click(container.querySelector('button[aria-label="Git Delta"]'));
    await flushEffects();

    await openTab('History');
    expect(container.textContent).toContain('Empty baseline (cannot restore)');

    const baselineTarget = Array.from(container.querySelectorAll('button')).find((button) => {
      const disabled = (button as HTMLButtonElement).disabled;
      return disabled && button.textContent?.includes('Set as reset target');
    });
    expect(baselineTarget).toBeDefined();
  });
});
