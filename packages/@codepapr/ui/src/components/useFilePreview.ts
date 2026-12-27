import { errorMessage } from '@codepapr/common';
import { convertFileSrc } from '@tauri-apps/api/core';
import { join } from '@tauri-apps/api/path';
import { useEffect, useMemo, useState } from 'react';
import type { createPreviewFileCache } from './previewFileCache';
import type { PreviewLocation } from '../utils/projectDiagnosticLocations';

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico']);

export function isImagePath(path: string): boolean {
  return IMAGE_EXTENSIONS.has(path.slice(path.lastIndexOf('.')).toLowerCase());
}

async function imageUrl(workspacePath: string, relativePath: string, version: number, attempt: number) {
  // 只使用已授权的 asset 协议。版本号确保同名图片更新后刷新 WebView 缓存。
  const url = convertFileSrc(await join(workspacePath, relativePath));
  if (attempt) return `${url}?v=${version}-${attempt}`;
  return version > 0 ? `${url}?v=${version}` : url;
}

interface Preview {
  content?: string;
  truncated?: boolean;
  imageUrl?: string;
  error?: string;
  firstLine?: number;
  missingTarget?: boolean;
}

export function useFilePreview(
  workspacePath: string,
  path: string | null,
  cache: ReturnType<typeof createPreviewFileCache>,
  target?: PreviewLocation,
) {
  const selection = useMemo(() => ({ workspacePath, path, target }), [workspacePath, path, target]);
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(() => ({
    selection, cache, attempt, cached: selection.path ? cache.get(selection.path, selection.target) : undefined,
  }), [selection, cache, attempt]);
  const [result, setResult] = useState<(Preview & { request: typeof request }) | null>(null);

  useEffect(() => {
    const { selection: { workspacePath, path, target }, cache, cached } = request;
    if (!workspacePath || !path || cached) {
      setResult(cached ? { request, ...cached } : null);
      return;
    }
    let cancelled = false;
    const read = isImagePath(path)
      ? imageUrl(workspacePath, path, cache.version, request.attempt).then((imageUrl) => ({ imageUrl }))
      : cache.readSelected(path, target);

    void read.then(
      (file) => { if (!cancelled) setResult({ request, ...file }); },
      (error) => { if (!cancelled) setResult({ request, error: errorMessage(error) || 'IPC' }); },
    );
    return () => { cancelled = true; };
  }, [request]);

  const current = request.cached ?? (result?.request === request ? result : undefined);
  // During a background refresh keep this editor mounted until its replacement
  // arrives. A new location, workspace or read failure immediately ends reuse.
  const retained = !current && result?.request.selection === selection && result.content !== undefined;
  const view: Preview | undefined = retained ? result : current;
  return {
    previewContent: view?.content ?? '',
    previewTruncated: view?.truncated ?? false,
    firstLine: view?.firstLine,
    missingTarget: view?.missingTarget,
    previewError: view?.error,
    isReadingFile: !!workspacePath && !!path && !current,
    hasPreviewContent: view?.content !== undefined,
    imagePreviewUrl: view?.imageUrl,
    retryPreview: () => {
      // The failed window may have left an obsolete file head in this cache.
      if (path) cache.invalidate(path);
      setAttempt(n => n + 1);
    },
    failImage: (error: string) => setResult((current) => current?.request === request ? { request, error } : current),
  };
}
