import { lazy, Suspense, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { WorkspaceProjectGraphResult } from '@codepapr/core';
import { useAgentStore } from '../../store/agentStore';
import { toast } from '../../store/toastStore';
import { FieldCard } from '../forms';
import type { Lang } from '../../utils/i18n';
import { graphStrings } from '../knowledgeGraph/labels';
import { parseGraphCache } from '../knowledgeGraph/model';
import type { Translation } from './types';

const ProjectGraphKnowledgeGraph = lazy(() => import('../ProjectGraphKnowledgeGraph'));

interface Props { t: Translation; lang: Lang; hasChanges?: () => boolean }

export function SettingsKnowledgeGraph(props: Props) {
  const workspacePath = useAgentStore((s) => s.workspacePath);
  return <GraphCard key={workspacePath} workspacePath={workspacePath} {...props} />;
}

function GraphCard({ workspacePath, t, lang, hasChanges }: Props & { workspacePath: string }) {
  const generating = useAgentStore((s) => s.projectGraphLoading);
  const [graph, setGraph] = useState<WorkspaceProjectGraphResult | null>(null);
  const [open, setOpen] = useState<WorkspaceProjectGraphResult | null>(null);
  const [version, reload] = useState(0);
  const [status, setStatus] = useState<'loading' | 'error' | 'ready'>('loading');
  const text = graphStrings[lang];
  const hasWorkspace = !!workspacePath.trim();
  useEffect(() => {
    if (!hasWorkspace) return;
    let active = true;
    const onReady = (event: Event) => {
      if ((event as CustomEvent<string>).detail === workspacePath) reload((n) => n + 1);
    };
    window.addEventListener('codepapr:project-graph-ready', onReady);
    setStatus('loading');
    void invoke<string | null>('load_projectgraph_cache', { workspacePath })
      .then(parseGraphCache)
      .then((result) => {
        if (!active) return;
        setGraph(result);
        setStatus('ready');
      })
      .catch(() => {
        if (!active) return;
        setGraph(null);
        setStatus('error');
      });
    return () => {
      active = false;
      window.removeEventListener('codepapr:project-graph-ready', onReady);
    };
  }, [workspacePath, hasWorkspace, version]);

  function openFile(path: string, line?: number) {
    const store = useAgentStore.getState();
    if (store.workspacePath !== workspacePath) return;
    setOpen(null);
    store.requestSelectWorkspaceFile(path, line);
    if (hasChanges?.()) toast.info(text.openAfterSettings);
    else store.setShowSettings(false);
  }

  return (
    <>
      <FieldCard>
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-fg">{t.workspaceProjectGraphKnowledgeGraph}</h3>
            <p className="mt-2 text-[11px] leading-relaxed text-fg-soft">{t.workspaceProjectGraphKnowledgeGraphTip}</p>
            <p className="mt-1 text-[11px] leading-relaxed text-fg-muted" role="status">
              {!hasWorkspace ? t.settingsLspGraphNeedWorkspace
                : status === 'loading' ? t.workspaceInsightsLoading
                : status === 'error' ? text.loadError
                : graph ? t.settingsLspGraphReady : generating ? t.workspaceInsightsLoading : t.settingsLspGraphEmpty}
            </p>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1">
            <button type="button" onClick={() => setOpen(graph)} disabled={!graph || status !== 'ready'}
              className="rounded-lg border border-line px-3 py-1.5 text-xs text-fg-muted hover:border-accent-soft hover:text-fg disabled:cursor-not-allowed disabled:opacity-50">
              {t.settingsLspGraphOpen}
            </button>
            {hasWorkspace && !graph && status !== 'loading' && (
              <button type="button" onClick={() => reload((n) => n + 1)}
                className="rounded px-2 py-1 text-xs text-accent-text hover:bg-hover">{text.refresh}</button>
            )}
          </div>
        </div>
      </FieldCard>
      {open && (
        <Suspense fallback={<div role="status" className="p-3 text-xs text-fg-muted">{t.workspaceInsightsLoading}</div>}>
          <ProjectGraphKnowledgeGraph projectGraph={open} t={t} lang={lang}
            onClose={() => setOpen(null)} onOpen={openFile} />
        </Suspense>
      )}
    </>
  );
}
