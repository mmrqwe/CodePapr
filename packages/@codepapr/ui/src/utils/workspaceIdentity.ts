import { invoke } from '@tauri-apps/api/core';
import { detectPlatform, isCaseInsensitiveFilesystem } from './pathComparison';

/** Only spelling changes that cannot select another directory. Never replace
 *  the actual path sent to the host with a comparison or queue key. */
export function workspacePathKey(path: string, windows = detectPlatform() === 'win32'): string {
  if (windows) {
    path = path.replace(/\\/g, '/')
      .replace(/^\/\/\?\/UNC\//i, '//')
      .replace(/^\/\/\?\/(?=[a-z]:\/)/i, '')
      .replace(/^[a-z]:\//i, drive => drive.toUpperCase());
    if (/^[A-Z]:\/+$/.test(path)) return path.slice(0, 3);
  }
  return path.replace(/\/+$/, '') || (path ? '/' : '');
}

/** Possible aliases must wait for outstanding saves. This key may serialize
 *  two projects on a case-sensitive volume, so never use it to share data. */
export function workspaceQueueKey(path: string): string {
  const key = workspacePathKey(path);
  return isCaseInsensitiveFilesystem() ? key.toLowerCase() : key;
}

/** Only compare the active and explicitly selected folders. A case-sensitive
 *  volume or an older/unavailable host must not silently discard a draft. */
export function compareWorkspacePaths(left: string, right: string): boolean | Promise<boolean> {
  const a = workspacePathKey(left);
  const b = workspacePathKey(right);
  if (a === b) return true;
  if (!isCaseInsensitiveFilesystem() || a.toLowerCase() !== b.toLowerCase()) return false;
  return invoke<boolean>('same_workspace_paths', { left, right }).then(same => same === true, () => false);
}
