import { MonacoDiffEditor } from './MonacoDiffEditor';
import { useAgentStore } from '../store/agentStore';
import { isWorktreeRef, type ReviewFileEntry, type ReviewScope } from '../utils/codeReview';
import { languageFromPath } from '../utils/editorLanguage';
import { getTranslation, normalizeLang } from '../utils/i18n';
import { useSettingsDialog } from './settings/useSettingsDialog';
import { DiffReadError } from './readDiffFile';
import { useReviewRange } from './useReviewRange';

const STATUS_COLORS: Record<ReviewFileEntry['status'], string> = {
  added: 'text-ok',
  modified: 'text-warn',
  deleted: 'text-danger',
  renamed: 'text-info',
};

interface CodeReviewPanelProps {
  scope: ReviewScope;
  onClose: () => void;
}

function shortRef(ref: string, lang: 'zh-CN' | 'zh-TW' | 'en'): string {
  if (isWorktreeRef(ref)) {
    return lang === 'en' ? 'Working Tree' : lang === 'zh-TW' ? '工作區' : '当前工作区';
  }
  // 显示前 7 位（commit short hash 风格），其他 ref 名（HEAD/HEAD~1/branch）原样保留。
  if (/^[0-9a-f]{8,40}$/i.test(ref)) {
    return ref.slice(0, 7);
  }
  return ref;
}

export function CodeReviewPanel(props: CodeReviewPanelProps) {
  const workspacePath = useAgentStore((state) => state.workspacePath);
  // 切换工作区或比较范围时同步清空选择，避免用上一份文件列表请求新工作区。
  const key = JSON.stringify([workspacePath, props.scope.baseRef, props.scope.headRef]);
  return <ReviewRange key={key} {...props} workspacePath={workspacePath} />;
}

function ReviewRange({ workspacePath, scope, onClose }: CodeReviewPanelProps & { workspacePath: string }) {
  const lang = useAgentStore((state) => normalizeLang(state.settings.lang));
  const t = getTranslation(lang);
  const { titleId, dialogProps } = useSettingsDialog(onClose);
  const { files, activeFile, content, error, selectFile, retry, refreshing } = useReviewRange(workspacePath, scope, t);
  const baseLabel = shortRef(scope.baseRef, lang);
  const headLabel = shortRef(scope.headRef, lang);
  const title = lang === 'en' ? 'Code Comparison' : lang === 'zh-TW' ? '程式碼對比' : '代码对比';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-overlay p-4 backdrop-blur-sm">
      <div {...dialogProps} className="flex h-[88vh] w-full max-w-7xl flex-col overflow-hidden rounded-2xl border border-line bg-base shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-line px-5 py-4">
          <div className="flex items-center gap-3">
            <h2 id={titleId} className="text-sm font-semibold text-fg">
              {title}
            </h2>
            <span className="rounded-full border border-line bg-raised px-2.5 py-0.5 font-mono text-[10px] text-fg-muted">
              {baseLabel} → {headLabel}
            </span>
            {files && files.length > 0 && (
              <span className="text-[11px] text-fg-muted">
                {files.length} {lang === 'en' ? (files.length === 1 ? 'file' : 'files') : lang === 'zh-TW' ? '個檔案' : '个文件'}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t.appModalClose}
            className="text-lg leading-none text-fg-muted transition-colors hover:text-fg"
          >
            ×
          </button>
        </div>

        <div className="flex min-h-0 flex-1">
          {/* File list sidebar */}
          <div className="w-[min(36%,14rem)] shrink-0 overflow-y-auto border-r border-line bg-base">
            {files?.map((file) => (
              <button
                key={file.path}
                type="button"
                onClick={() => selectFile(file)}
                aria-current={activeFile?.path === file.path}
                className={`flex w-full items-center gap-2 border-l-2 px-3 py-2 text-left text-xs transition-colors ${
                  activeFile?.path === file.path
                    ? 'border-accent bg-accent-soft text-fg'
                    : 'border-transparent text-fg-muted hover:bg-slate-700/30'
                }`}
              >
                <span className={`shrink-0 font-mono text-[10px] ${STATUS_COLORS[file.status]}`}>
                  {file.status[0].toUpperCase()}
                </span>
                <span className="min-w-0 flex-1 truncate">{file.path}</span>
              </button>
            ))}
          </div>

          {/* Diff viewer */}
          <div className="flex min-w-0 flex-1 flex-col">
            {activeFile && (
              <div className="break-all border-b border-line px-4 py-2 font-mono text-xs text-fg-soft">
                {activeFile.oldPath && `${activeFile.oldPath} → `}{activeFile.path}
              </div>
            )}
            {error ? (
              <div role="alert" className="overflow-auto break-words border-b border-danger-bg bg-danger-bg px-4 py-2 text-xs text-danger">
                {error instanceof DiffReadError ? error.message
                  : error.message ? t.workspaceGitCommitFilesErrorPrefix + error.message : t.workspaceGitActionFailed}
                <button type="button" className="ml-2 underline" onClick={() => {
                  dialogProps.ref.current?.focus({ preventScroll: true });
                  retry();
                }}>{t.onboardingRetry}</button>
              </div>
            ) : activeFile && content ? (
              <div className="relative min-h-0 flex-1" aria-busy={refreshing}>
                {refreshing && <div role="status" className="absolute right-1 top-1 z-10 bg-base text-xs text-fg-muted">{t.workspaceGitFileDiffLoading}</div>}
                <MonacoDiffEditor
                  closeAction={{ label: t.appModalClose, run: onClose }}
                  originalValue={content[0]}
                  modifiedValue={content[1]}
                  language={languageFromPath(activeFile.path)}
                  ariaLabel={title}
                  minHeight={0}
                />
              </div>
            ) : (
              <div role="status" className="flex h-full items-center justify-center text-xs text-fg-muted">
                {files === null ? t.workspaceGitCommitFilesLoading : activeFile ? t.workspaceGitFileDiffLoading
                  : lang === 'en' ? 'No file changes in this range.' : lang === 'zh-TW' ? '此範圍內沒有檔案改動。' : '此范围内没有文件改动。'}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
