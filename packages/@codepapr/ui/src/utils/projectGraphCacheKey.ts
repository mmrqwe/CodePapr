import { sha256 } from '@codepapr/common';
import { IS_LITE } from '../buildFlavor';

export interface InsightCacheSettings {
  insightMaxDepth: number;
  insightMaxSourceFiles: number;
  insightMaxFileBytes: number;
  insightMaxSymbols: number;
  insightMaxEdges: number;
  insightMaxTreeEntries: number;
  disabledFamilies?: string;
}

export interface InsightCacheEntry {
  path: string;
  isDir: boolean;
  bytes: number;
  mtimeMs?: number;
}

export function computeInsightCacheKey(
  workspacePath: string,
  entries: readonly InsightCacheEntry[],
  settings: InsightCacheSettings,
  contentFingerprint: string = '',
): string {
  const entrySummary = [...entries]
    .map((entry) => `${entry.path}\0${entry.isDir ? 'd' : 'f'}\0${entry.bytes}\0${entry.mtimeMs ?? 0}`)
    .sort()
    .join('\n');
  return [
    IS_LITE ? 'graph-v5-lite' : 'graph-v5',
    workspacePath,
    settings.disabledFamilies ?? '',
    String(entries.length),
    String(settings.insightMaxDepth),
    String(settings.insightMaxSourceFiles),
    String(settings.insightMaxFileBytes),
    String(settings.insightMaxSymbols),
    String(settings.insightMaxEdges),
    String(settings.insightMaxTreeEntries),
    sha256(entrySummary),
    sha256(contentFingerprint),
  ].join('|');
}
