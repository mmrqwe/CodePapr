import { useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { WorkspaceProjectGraphResult } from '@codepapr/core';
import { useAgentStore } from '../../store/agentStore';
import type { WorkspaceListEntry } from '../../tools/workspaceToolUtils';
import type { Lang } from '../../utils/i18n';
import type { GraphProgress } from '../../workers/buildGraph';
import { graphLimits } from './graphInputs';
import { loadGraph } from './loadGraph';

export interface WorkspaceGraphInput {
  workspacePath: string;
  entries: WorkspaceListEntry[];
  truncated?: boolean;
  lang: Lang;
  canStartLoading?: boolean;
  onProgressChange?: (progress: GraphProgress | null, isLoading: boolean) => void;
}

const readErrors = {
  'zh-CN': '无法读取源文件，请检查工作区权限。',
  'zh-TW': '無法讀取原始碼，請檢查工作區權限。',
  en: 'Could not read the source files. Check workspace permissions.',
};

export function useWorkspaceGraph({
  workspacePath, entries, truncated = false, canStartLoading = true, lang, onProgressChange,
}: WorkspaceGraphInput) {
  const limits = useAgentStore(useShallow((s) => graphLimits(s.settings)));
  const mutation = useAgentStore((s) => s.workspaceMutationVersion);
  const agentBusy = useAgentStore((s) => s.isLoading);
  const [graph, setGraph] = useState<WorkspaceProjectGraphResult | null>(null);
  const [error, setError] = useState('');
  const [progress, setProgress] = useState<GraphProgress | null>(null);
  const [version, setVersion] = useState(0);
  const active = useRef<AbortController>();
  const seen = useRef(mutation);
  const latest = useRef({ entries, lang });
  latest.current = { entries, lang };

  useEffect(() => {
    onProgressChange?.(progress, !!progress);
  }, [onProgressChange, progress]);

  // Watcher and agent writes share a debounced mutation version. Wait for the
  // turn to settle and read a fresh directory list, even for same-size edits.
  useEffect(() => {
    if (agentBusy || seen.current === mutation) return;
    const timer = window.setTimeout(() => {
      seen.current = mutation;
      setVersion((v) => v + 1);
    }, 500);
    return () => window.clearTimeout(timer);
  }, [agentBusy, mutation]);

  useEffect(() => {
    if (!canStartLoading || !workspacePath) {
      setProgress(null);
      if (!workspacePath || !latest.current.entries.length) {
        setGraph(null);
        setError('');
      }
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setError('');
    void loadGraph({
      workspacePath, limits, initial: latest.current.entries, truncated,
      refresh: version > 0, signal, readError: readErrors[latest.current.lang],
      report(phase, current) {
        if (!signal.aborted) setProgress({ phase, current, total: 5 });
      },
    }).then((next) => {
      if (!signal.aborted) setGraph(next);
    }).catch((reason) => {
      if (signal.aborted) return;
      setGraph(null);
      setError(reason instanceof Error ? reason.message : String(reason));
    }).finally(() => {
      if (!signal.aborted) setProgress(null);
    });
    return () => {
      controller.abort();
      active.current = undefined;
    };
  }, [canStartLoading, workspacePath, truncated, limits, version]);

  function cancel() {
    active.current?.abort();
    setProgress(null);
  }

  return { graph, error, progress, cancel, refresh: () => setVersion((v) => v + 1) };
}
