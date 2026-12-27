import { sha256 } from '@codepapr/common';
import { filePathFromFileUri, workspaceFileUri } from '@codepapr/core';
import { digestCanonical } from '../utils/messageBatchEncoding';

const scopes = new WeakMap<object, WorkspaceFileVersions>();

/** 主线程每轮复用同一注册表。Worker 的每个工具拥有独立 signal，主请求和 App 请求可并行。 */
export function bindWorkspaceFileTurn(target: object, owner: object): void {
  scopes.set(target, workspaceFileVersions(owner));
}

export function workspaceFileVersions(registry: object, signal?: AbortSignal): WorkspaceFileVersions {
  const current = (signal && scopes.get(signal)) ?? scopes.get(registry);
  if (current) return current;
  const versions = new WorkspaceFileVersions();
  scopes.set(registry, versions);
  return versions;
}

export function workspaceFileKey(workspace: string, path: string): string {
  const absolute = filePathFromFileUri(workspaceFileUri(workspace, path));
  if (!absolute) throw new Error(`无法确认文件路径 ${path}，已取消修改。`);
  return /^(?:[A-Za-z]:\/|\/\/)/.test(absolute) ? absolute.toLowerCase() : absolute;
}

// 小文件直接计算，较大的文件交给异步 WebCrypto，避免长时间占用 UI 线程。
function digest(content: string) {
  return content.length < 65_536 ? sha256(content) : digestCanonical(content);
}

type FileVersion = { target: string; hash: string | Promise<string> };

/** 只留本次请求最近 256 条路径记录。目录别名和实际路径共用一份摘要。 */
export class WorkspaceFileVersions {
  private readonly versions = new Map<string, FileVersion>();

  private put(key: string, version: FileVersion): void {
    this.versions.delete(key);
    if (this.versions.size >= 256) this.versions.delete(this.versions.keys().next().value!);
    this.versions.set(key, version);
  }

  remember(workspace: string, path: string, content: string, resolved = path): void {
    const request = workspaceFileKey(workspace, path);
    const target = path === resolved ? request : workspaceFileKey(workspace, resolved);
    const version = { target, hash: digest(content) };
    if (target !== request) this.put(request, version);
    this.put(target, version);
  }

  async check(workspace: string, path: string, current: { path: string; content: string } | null) {
    const request = workspaceFileKey(workspace, path);
    const target = current?.path && current.path !== path ? workspaceFileKey(workspace, current.path) : request;
    const prior = this.versions.get(request);
    const expected = this.versions.get(target) ?? prior;
    if (expected === undefined) return;
    // 即使两个文件内容相同，仍不能在读取后跟随被重新指向的目录别名。
    if (current === null || (prior && prior.target !== target) || expected.target !== target
      || await expected.hash !== await digest(current.content)) {
      throw new Error(`FILE_WRITE_CONFLICT: ${path} 在读取后已改变，请重新读取后再写入`);
    }
  }
}
