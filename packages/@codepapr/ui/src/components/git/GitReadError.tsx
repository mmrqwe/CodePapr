import { getTranslation, type Lang } from '../../utils/i18n';

export function GitReadError({ message, lang, retry }: { message: string; lang?: Lang; retry: () => void }) {
  const t = getTranslation(lang);
  return (
    <div role="alert" className="rounded-lg bg-danger-bg px-2 py-1 text-[11px] text-danger [overflow-wrap:anywhere]">
      {t.workspaceGitCommitFilesErrorPrefix}{message}
      <button type="button" className="ml-2 rounded px-1 font-semibold underline" onClick={retry}>
        {lang === 'en' ? 'Retry' : lang === 'zh-TW' ? '重試' : '重试'}
      </button>
    </div>
  );
}
