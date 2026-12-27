import { useState } from 'react';
import type { IContextSnapshot } from '@codepapr/types';
import { getTranslation, type Lang } from '../utils/i18n';
import { copyText } from '../utils/copyText';
import { MemoryFilePanel } from './MemoryFilePanel';
import { contextText } from './contextInspector/timeline';
import { ContextView } from './contextInspector/ContextView';

export { previewContextRow } from './contextInspector/timeline';

interface ContextInspectorModalProps {
  snapshot: IContextSnapshot | null;
  emptyMessage?: string;
  sessionId?: string;
  lang?: Lang;
  /** 提供后启用「项目记忆」管理标签页（ADR-008/009 可观测性）。 */
  workspacePath?: string;
  onClose?: () => void;
  onMemoryDirtyChange?: (dirty: boolean) => void;
  /** 嵌入组合统计弹窗时只渲染内容，由外层负责遮罩与关闭。 */
  embedded?: boolean;
}

export function ContextInspectorModal({
  snapshot, sessionId, emptyMessage, lang, workspacePath, onClose, onMemoryDirtyChange, embedded = false,
}: ContextInspectorModalProps) {
  const t = getTranslation(lang);
  const [activeTab, setActiveTab] = useState<'context' | 'memory'>('context');
  const [memoryVisited, setMemoryVisited] = useState(false);
  const [memoryDirty, setMemoryDirty] = useState(false);

  const shell = (
    <div className={embedded
      ? 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden'
      : 'flex h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-line bg-base shadow-2xl'}>
      <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
        <div className="min-w-0">
          {!embedded && (
            <h2 className="text-sm font-semibold text-fg">{t.contextInspectorTitle}</h2>
          )}
          <p className={`text-xs text-fg-muted ${embedded ? '' : 'mt-0.5'}`}>{t.contextInspectorTip}</p>
        </div>
        <div className="flex items-center gap-2">
          {workspacePath ? (
            <span className="flex rounded-md border border-line p-0.5">
              <button
                type="button"
                onClick={() => setActiveTab('context')}
                className={`rounded px-2 py-0.5 text-[10px] font-medium transition-colors ${
                  activeTab === 'context'
                    ? 'bg-accent-soft text-accent-text'
                    : 'text-fg-muted hover:text-fg-soft'
                }`}
              >
                {t.viewContext}
              </button>
              <button
                type="button"
                onClick={() => { setMemoryVisited(true); setActiveTab('memory'); }}
                className={`rounded px-2 py-0.5 text-[10px] font-medium transition-colors ${
                  activeTab === 'memory'
                    ? 'bg-accent-soft text-accent-text'
                    : 'text-fg-muted hover:text-fg-soft'
                }`}
              >
                {t.memoryFileTitle}
              </button>
            </span>
          ) : null}
          {activeTab === 'context' && snapshot ? (
            <button
              type="button"
              onClick={() => void copyText(() => contextText(snapshot, t), lang)}
              className="rounded-lg border border-line px-2.5 py-1.5 text-xs font-medium text-fg-soft transition-colors hover:border-accent hover:text-fg"
            >
              {t.copy}
            </button>
          ) : null}
          {!embedded && onClose ? (
            <button
              type="button"
              onClick={() => { if (!memoryDirty || window.confirm(t.memoryFileDiscard)) onClose(); }}
              className="text-lg leading-none text-fg-muted transition-colors hover:text-fg"
              title={t.cancel}
            >
              ×
            </button>
          ) : null}
        </div>
      </div>

      {memoryVisited && workspacePath && (
        <div className={activeTab === 'memory' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
          <MemoryFilePanel workspacePath={workspacePath} lang={lang}
            onDirtyChange={embedded ? onMemoryDirtyChange : setMemoryDirty} />
        </div>
      )}
      {snapshot ? (
        <ContextView key={sessionId} snapshot={snapshot} t={t} visible={activeTab === 'context'} />
      ) : activeTab === 'context' && (
        <div className="flex flex-1 items-center justify-center text-sm text-fg-muted">{emptyMessage}</div>
      )}
    </div>
  );

  return embedded ? shell : (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-overlay p-3 backdrop-blur-sm md:p-4">
      {shell}
    </div>
  );
}
