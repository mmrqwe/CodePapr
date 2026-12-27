import type { RefObject } from 'react';
import type { getTranslation } from '../../utils/i18n';
import type { useComposerAttachments } from './useComposerAttachments';
import type { useSessionDraft } from './useSessionDraft';
import { ATTACHMENT_ACCEPT } from './utils';

interface Props {
  draft: ReturnType<typeof useSessionDraft>;
  attachments: ReturnType<typeof useComposerAttachments>;
  t: ReturnType<typeof getTranslation>;
  fileInputRef: RefObject<HTMLInputElement>;
  onPreview: (url: string) => void;
}

export function DraftAttachments({ draft, attachments, t, fileInputRef, onPreview }: Props) {
  const { pendingImages, pendingFiles, unsent } = draft;
  const saved = unsent?.[0];
  return (
    <>
      {saved && (
        <div className="mb-2 flex items-center gap-2 rounded-lg border border-line bg-raised px-2 py-1.5 text-xs text-fg-muted">
          <span>{t.storedDrafts.replace('{count}', String(unsent.length))}</span>
          <span className="min-w-0 flex-1 truncate text-fg-soft">
            {saved.draft || saved.files[0]?.name || t.taskTitleImageTask.replace('{{count}}', String(saved.images.length))}
          </span>
          <button
            type="button" data-restore-draft className="rounded px-1 text-accent-text hover:underline disabled:opacity-50"
            onClick={() => draft.takeUnsent()} disabled={attachments.busy}
          >
            {t.restoreDraft}
          </button>
          <button
            type="button" title={t.discardDraft} aria-label={t.discardDraft}
            className="rounded px-1 text-base hover:text-danger" onClick={() => draft.takeUnsent(true)}
          >
            ×
          </button>
        </div>
      )}
      {attachments.busy && (
        <div className="mb-2 flex items-center gap-2 text-xs text-fg-muted">
          <p role="status">{t.readingAttachments}</p>
          <button type="button" data-cancel-attachments onClick={attachments.cancel}
            className="rounded px-1 text-accent-text hover:underline">
            {t.cancel}
          </button>
        </div>
      )}
      <input
        ref={fileInputRef}
        type="file"
        accept={ATTACHMENT_ACCEPT}
        multiple
        onChange={attachments.onSelect}
        className="hidden"
      />
      {pendingFiles.length > 0 && (
        <div className="mb-1.5 flex max-h-28 flex-wrap gap-1.5 overflow-y-auto">
          {pendingFiles.map((file) => (
            <div key={file.id} className="group flex items-center gap-1 rounded-md border border-accent-soft bg-accent-soft px-2 py-1">
              <svg className="w-3.5 h-3.5 flex-shrink-0 text-accent" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" />
                <path strokeLinecap="round" strokeLinejoin="round" d="M14 2v6h6" />
              </svg>
              <span className="text-xs font-medium text-accent-text max-w-[140px] truncate" title={file.name}>{file.name}</span>
              <button
                type="button"
                onClick={() => draft.setPendingFiles((files) => files.filter((item) => item.id !== file.id))}
                aria-label={`${t.cancel} · ${file.name}`} title={t.cancel}
                className="flex-shrink-0 ml-0.5 rounded-full p-0.5 text-accent hover:bg-accent-soft hover:text-fg transition-colors"
              >
                <svg className="w-3 h-3" fill="none" stroke="currentColor" strokeWidth="2.5" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M18 6L6 18M6 6l12 12" />
                </svg>
              </button>
            </div>
          ))}
        </div>
      )}
      {pendingImages.length > 0 && (
        <div className="flex flex-wrap gap-2 mb-1.5">
          {pendingImages.map((image, index) => (
            <div key={image.id} className="relative group">
              <button
                type="button" className="block"
                aria-label={t.taskTitleImageTask.replace('{{count}}', String(index + 1))}
                onClick={() => onPreview(image.dataUri)}
              >
                <img src={image.dataUri} alt="" className="h-10 w-10 rounded-lg border border-line object-cover" />
              </button>
              <button
                type="button"
                onClick={() => draft.setPendingImages((images) => images.filter((item) => item.id !== image.id))}
                aria-label={`${t.cancel} · ${t.taskTitleImageTask.replace('{{count}}', String(index + 1))}`}
                title={t.cancel}
                className="absolute -right-1 -top-1 h-4 w-4 rounded-full border border-line bg-raised
                           text-[9px] leading-none text-fg-soft hover:text-fg"
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
