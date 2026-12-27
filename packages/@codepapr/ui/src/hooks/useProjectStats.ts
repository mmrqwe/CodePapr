import { errorMessage } from '@codepapr/common';
import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

export interface ProjectLanguageStat {
  id: string;
  label: string;
  files: number;
  lines: number;
  code: number;
  blank: number;
  comment: number;
}

export interface DirectoryStat {
  name: string;
  files: number;
  lines: number;
}

export interface FileSizeBucket {
  label: string;
  files: number;
  lines: number;
}

export interface CodeRatio {
  code: number;
  config: number;
  doc: number;
  lockfile?: number;
}

interface AverageMetrics {
  avgLinesPerFile: number;
  medianLinesPerFile: number;
  maxLinesPerFile: number;
  totalTextFiles: number;
}

interface ProjectStatsResult {
  totalFiles: number;
  totalDirectories: number;
  textFiles: number;
  codeFiles: number;
  skippedFiles: number;
  totalLines: number;
  codeLines: number;
  blankLines: number;
  commentLines: number;
  languages: ProjectLanguageStat[];
  largestFile: {
    path: string;
    lines: number;
  } | null;
  truncated: boolean;
  directoryBreakdown: DirectoryStat[];
  fileSizeDistribution: FileSizeBucket[];
  codeRatio: CodeRatio;
  avgMetrics: AverageMetrics;
}

function formatLanguageLabel(language: string): string {
  switch (language) {
    case 'typescript': return 'TypeScript';
    case 'javascript': return 'JavaScript';
    case 'csharp': return 'C#';
    case 'cpp': return 'C/C++';
    case 'shell': return 'Shell';
    case 'ini': return 'INI/TOML';
    case 'json': return 'JSON';
    case 'markdown': return 'Markdown';
    case 'plaintext': return 'Plain Text';
    case 'xml': return 'XML';
    case 'yaml': return 'YAML';
    case 'objective-c': return 'Objective-C';
    case 'fsharp': return 'F#';
    case 'pgsql': return 'PostgreSQL';
    case 'mysql': return 'MySQL';
    default: return language.charAt(0).toUpperCase() + language.slice(1);
  }
}

type RawProjectStats = Omit<ProjectStatsResult, 'languages'> & {
  languages: Omit<ProjectLanguageStat, 'label'>[];
};

async function loadProjectStats(workspacePath: string): Promise<ProjectStatsResult> {
  const raw = await invoke<RawProjectStats>('compute_project_stats', { workspacePath });
  return {
    ...raw,
    languages: raw.languages.map((lang) => ({
      ...lang,
      label: formatLanguageLabel(lang.id),
    })),
  };
}

const statsCache = new Map<string, { stats: ProjectStatsResult; at: number }>();

export function resetProjectStatsCache(): void {
  statsCache.clear();
}

/** Used by a keyed project view. Keep its last successful snapshot during refresh. */
export function useProjectStats(workspacePath: string) {
  const [snapshot, setSnapshot] = useState(() => statsCache.get(workspacePath));
  const [isLoading, setIsLoading] = useState(Boolean(workspacePath));
  const [error, setError] = useState('');
  const [scanFiles, setScanFiles] = useState(0);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!workspacePath) return;
    let active = true;
    let running = false;
    setIsLoading(true);
    setScanFiles(0);
    setError('');
    // Strict Mode may immediately dispose of the first effect. Starting a scan
    // in that effect would cancel a real scan for the same native workspace.
    void Promise.resolve().then(async () => {
      if (!active) return;
      running = true;
      try {
        const stats = await loadProjectStats(workspacePath);
        if (!active) return;
        const next = { stats, at: Date.now() };
        statsCache.set(workspacePath, next);
        setSnapshot(next);
      } catch (reason) {
        if (active) setError(errorMessage(reason));
      } finally {
        running = false;
        if (active) setIsLoading(false);
      }
    });
    return () => {
      active = false;
      if (running) void invoke('cancel_project_stats', { workspacePath }).catch(() => undefined);
    };
  }, [workspacePath, attempt]);

  useEffect(() => {
    if (!workspacePath || typeof listen !== 'function') return;
    let active = true;
    let unlisten: UnlistenFn | undefined;
    void listen<{ workspacePath: string; files: number }>('project-stats-progress', (event) => {
      if (!active) return;
      if (event.payload.workspacePath !== workspacePath) return;
      setScanFiles(event.payload.files);
    }).then((fn) => {
      if (!active) {
        fn();
        return;
      }
      unlisten = fn;
    }).catch(() => undefined);
    return () => {
      active = false;
      unlisten?.();
    };
  }, [workspacePath]);

  return {
    stats: snapshot?.stats,
    statsAt: snapshot?.at ?? null,
    scanFiles,
    isLoading,
    error,
    refreshStats: () => setAttempt(current => current + 1),
  };
}
