import { afterEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { compareWorkspacePaths, workspacePathKey, workspaceQueueKey } from './workspaceIdentity';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const original = process.platform;
const platform = (value: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value });

afterEach(() => {
  platform(original);
  vi.resetAllMocks();
});

describe('workspace identity', () => {
  it('normalizes Windows drive and share spelling without folding directory names', () => {
    platform('win32');
    expect(compareWorkspacePaths('\\\\?\\C:\\项目 A\\', 'c:/项目 A')).toBe(true);
    expect(compareWorkspacePaths('\\\\?\\UNC\\host\\share', '//host/share/')).toBe(true);
    expect(compareWorkspacePaths('c:/', 'C:\\')).toBe(true);
    expect(compareWorkspacePaths('C:', 'C:/')).toBe(false);
    expect(compareWorkspacePaths('C:/项目', 'D:/项目')).toBe(false);
    expect(workspacePathKey('\\\\wsl$\\Ubuntu\\home\\A')).not.toBe(workspacePathKey('//wsl$/Ubuntu/home/a'));
    expect(invoke).not.toHaveBeenCalled();
  });

  it('retains literal backslashes and case on Linux', () => {
    platform('linux');
    expect(compareWorkspacePaths('/data/A', '/data/a')).toBe(false);
    expect(compareWorkspacePaths('/data/A\\B', '/data/A/B')).toBe(false);
    expect(compareWorkspacePaths('/data/a/', '/data/a')).toBe(true);
    expect(compareWorkspacePaths('/', '')).toBe(false);
    expect(workspaceQueueKey('/a')).not.toBe(workspaceQueueKey('/A'));
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each(['win32', 'darwin'] as const)('requires a native match for ambiguous %s paths', async value => {
    platform(value);
    const compare = () => compareWorkspacePaths('/Projects/文件', '/projects/文件');
    vi.mocked(invoke).mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockRejectedValueOnce('old host');
    expect(await compare()).toBe(true);
    expect(await compare()).toBe(false);
    expect(await compare()).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(3);
  });
});
