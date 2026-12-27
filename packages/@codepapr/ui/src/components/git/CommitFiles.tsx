import { useState } from 'react';
import { getTranslation, type Lang } from '../../utils/i18n';
import type { CommitChangedFiles } from '../../utils/snapshot';

const PAGE_SIZE = 60;

function changedFileStatusClass(status: string): string {
  switch (status) {
    case 'A':
      return 'border-ok-bg bg-ok-bg text-ok';
    case 'D':
      return 'border-danger-bg bg-danger-bg text-danger';
    case 'R':
    case 'C':
      return 'border-info-bg bg-info-bg text-info';
    case 'T':
      return 'border-warn-bg bg-warn-bg text-warn';
    case 'M':
    default:
      return 'border-accent-soft bg-accent-soft text-accent-text';
  }
}

export function CommitFiles({ files, lang }: { files: CommitChangedFiles['files']; lang?: Lang }) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  const t = getTranslation(lang);
  if (!files.length) return <div className="text-[10px] text-fg-muted">{t.workspaceGitCommitFilesEmpty}</div>;
  return (
    <>
      <ul className="space-y-1">
        {files.slice(0, limit).map((file) => (
          <li
            key={file.path}
            className="flex items-center gap-2 text-[10px]"
          >
            <span
              className={`inline-flex w-5 justify-center rounded border px-1 py-0.5 font-mono text-[9px] ${changedFileStatusClass(file.status)}`}
              title={file.status}
            >
              {file.status}
            </span>
            <span
              className="flex-1 truncate text-fg-soft"
              title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
            >
              {file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
            </span>
            {file.lineStatsUnavailable && <span className="text-warn">{t.workspaceGitStatsUnavailable}</span>}
            {!file.lineStatsUnavailable && file.additions > 0 && (
              <span className="text-ok">+{file.additions}</span>
            )}
            {!file.lineStatsUnavailable && file.deletions > 0 && (
              <span className="text-danger">−{file.deletions}</span>
            )}
          </li>
        ))}
      </ul>
      {limit < files.length && (
        <button
          type="button" onClick={() => setLimit(value => value + PAGE_SIZE)}
          className="w-full rounded-md border border-line py-1 text-[11px] text-fg-muted hover:text-fg"
        >
          {t.workspaceGitLoadMore} ({files.length - limit})
        </button>
      )}
    </>
  );
}
