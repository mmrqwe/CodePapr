import { errorMessage } from '@codepapr/common';
import { invoke } from '@tauri-apps/api/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { usePreviewStore } from '../store/previewStore';
import type { BackgroundProcessEntry, StopAllBackgroundProcessesResult } from '../tools/workspaceToolHelpers';
import { getTranslation, type Lang } from '../utils/i18n';
import { stopManagedProcess } from '../utils/stopManagedProcess';

const AUTO_REFRESH_MS = 5000;

function validProcess(row: BackgroundProcessEntry): boolean {
  return row && Number.isSafeInteger(row.pid) && row.pid > 0 && Number.isSafeInteger(row.startedAt)
    && typeof row.command === 'string' && Array.isArray(row.args) && row.args.every(arg => typeof arg === 'string')
    && (row.appDir == null || typeof row.appDir === 'string')
    && (row.previewUrl == null || typeof row.previewUrl === 'string')
    && (row.logTail == null || typeof row.logTail === 'string');
}

export function useBackgroundProcesses(workspacePath: string, lang?: Lang) {
  const t = getTranslation(lang);
  const [processes, setProcesses] = useState<BackgroundProcessEntry[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [stopError, setStopError] = useState('');
  const [stopping, setStopping] = useState<number | 'all' | null>(null);
  const pending = useRef({ mounted: false, revision: 0, loading: false, stopping: false });

  const refresh = useCallback(async (reason: 'manual' | 'poll' | 'after-stop' = 'manual') => {
    const state = pending.current;
    if (!state.mounted || !workspacePath.trim() || (state.stopping && reason !== 'after-stop')) return;
    // 慢调用期间跳过轮询，否则上一轮的结果总被下一轮作废。
    if (reason === 'poll' && state.loading) return;
    const request = ++state.revision;
    state.loading = true;
    if (reason === 'manual') {
      setIsLoading(true);
      setStopError('');
    }
    const preview = usePreviewStore.getState().activePreviewSession;
    try {
      const rows = await invoke<BackgroundProcessEntry[]>('list_background_processes', { workspacePath });
      if (request !== state.revision) return;
      if (!Array.isArray(rows) || !rows.every(validProcess)) throw new Error(t.backgroundProcessesLoadFailed);
      setProcesses(rows);
      if (preview?.workspacePath === workspacePath && preview.pid !== null
        && usePreviewStore.getState().activePreviewSession === preview
        && !rows.some(row => row.pid === preview.pid && (preview.startedAt == null || preview.startedAt === row.startedAt))) {
        usePreviewStore.getState().clearPreviewSessionByPid(preview.pid);
      }
      setLoadError('');
    } catch (error) {
      if (request === state.revision) setLoadError(errorMessage(error) || t.backgroundProcessesLoadFailed);
    } finally {
      if (request === state.revision) {
        state.loading = false;
        setIsLoading(false);
      }
    }
  }, [workspacePath, t]);

  useEffect(() => {
    const state = pending.current;
    state.mounted = true;
    void refresh();
    const timer = workspacePath.trim() ? window.setInterval(() => void refresh('poll'), AUTO_REFRESH_MS) : undefined;
    return () => {
      state.mounted = false;
      state.revision++;
      window.clearInterval(timer);
    };
  }, [refresh, workspacePath]);

  const stop = async (target: BackgroundProcessEntry | 'all') => {
    const state = pending.current;
    if (!state.mounted || !workspacePath.trim() || state.stopping) return;
    // 宿主会先移出注册表、等待退出，再把失败项放回，期间不可用快照判断已退出。
    state.stopping = true;
    state.revision++;
    setStopping(target === 'all' ? 'all' : target.pid);
    setStopError('');
    try {
      if (target === 'all') {
        const result = await invoke<StopAllBackgroundProcessesResult>('stop_all_background_processes', {
          workspacePath, source: 'background-process-panel-stop-all',
          processes: processes.map(({ pid, startedAt }) => ({ pid, startedAt })),
        });
        const failed = Number.isSafeInteger(result?.stopped) ? result.failed ?? 0 : processes.length;
        if (failed > 0) setStopError(t.backgroundProcessesStopAllFailed.replace('{count}', String(failed)));
      } else {
        await stopManagedProcess(target.pid, 'background-process-panel', lang, {
          workspacePath, startedAt: target.startedAt,
        });
      }
    } catch (error) {
      setStopError(errorMessage(error) || t.backgroundProcessesLoadFailed);
    } finally {
      await refresh('after-stop');
      state.stopping = false;
      setStopping(null);
    }
  };

  return { processes, refresh, isLoading, stop, stopping, error: stopError || loadError };
}
