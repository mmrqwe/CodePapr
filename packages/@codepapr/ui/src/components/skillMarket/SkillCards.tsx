import { useCallback, useEffect, useRef, useState } from 'react';
import { previewSkillMarkdown } from '../../tools/marketSkillInstall';
import type { SkillMarketListing } from '../../utils/marketSkillTypes';
import type { skillMarketText } from './text';

interface SkillProps {
  listing: SkillMarketListing;
  isInstalled: boolean;
  isInstalling: boolean;
  isUninstalling: boolean;
  installError?: string;
  onInstall: () => void;
  onUninstall: () => void;
  c: ReturnType<typeof skillMarketText>;
}

export function SkeletonCard() {
  return (
    <div className="rounded-2xl border border-line bg-base p-4">
      <div className="flex items-start gap-3">
        <div className="h-10 w-10 flex-shrink-0 animate-pulse rounded-xl bg-raised" />
        <div className="flex-1 space-y-2">
          <div className="h-4 w-2/3 animate-pulse rounded bg-raised" />
          <div className="h-3 w-1/3 animate-pulse rounded bg-raised" />
        </div>
      </div>
      <div className="mt-3 space-y-1.5">
        <div className="h-3 w-full animate-pulse rounded bg-raised" />
        <div className="h-3 w-4/5 animate-pulse rounded bg-raised" />
      </div>
      <div className="mt-3 flex gap-1.5">
        <div className="h-5 w-16 animate-pulse rounded-md bg-raised" />
        <div className="h-5 w-12 animate-pulse rounded-md bg-raised" />
      </div>
    </div>
  );
}

/** Keep the focused button in the DOM through pending, retry and update states. */
function SkillActions({
  listing, c, isInstalled, isInstalling, isUninstalling, installError, onInstall, onUninstall, detail,
}: SkillProps & { detail?: boolean }) {
  const primary = useRef<HTMLButtonElement>(null);
  const uninstall = useRef<HTMLButtonElement | null>(null);
  const bindUninstall = useCallback((button: HTMLButtonElement | null) => {
    if (!button && uninstall.current === document.activeElement) primary.current?.focus({ preventScroll: true });
    uninstall.current = button;
  }, []);
  const busy = isInstalling || isUninstalling;
  const plugin = detail && listing.isPlugin && !isInstalled;
  const label = isInstalling ? c.installing : isInstalled ? c.update : installError ? c.retry
    : plugin ? c.tryInstallSubskills : c.install;
  const buttonStyle = detail
    ? 'flex-1 rounded-xl border py-3 text-sm font-semibold'
    : 'rounded-lg px-3 py-1.5 text-[10px] font-semibold';
  const color = plugin ? 'border-warn-bg bg-warn-bg text-warn'
    : 'border-purple-500/50 bg-purple-500/20 text-purple-100 hover:bg-purple-500/35';

  return (
    <div className={detail ? 'border-t border-line px-6 py-4' : 'relative mt-auto border-t border-line pt-2.5'}>
      {installError && (
        <p role="alert" className="mb-2 max-h-16 overflow-y-auto break-words text-xs text-danger">{installError}</p>
      )}
      <div className="flex justify-end gap-2" aria-busy={busy}>
        <button ref={primary} type="button" aria-disabled={busy}
          onClick={() => { if (!busy) onInstall(); }}
          className={`${buttonStyle} ${color} transition-colors aria-disabled:opacity-70`}
        >
          {label}
        </button>
        {(isInstalled || isUninstalling) && (
          <button ref={bindUninstall} type="button" aria-disabled={busy}
            onClick={() => { if (!busy) onUninstall(); }}
            className={`${buttonStyle} border-danger-bg bg-danger-bg text-danger aria-disabled:opacity-70`}
          >
            {isUninstalling ? c.uninstalling : c.uninstall}
          </button>
        )}
      </div>
    </div>
  );
}

export function ListingCard({ onSelect, ...props }: SkillProps & {
  onSelect: (listing: SkillMarketListing, trigger: HTMLButtonElement) => void;
}) {
  const { listing, c } = props;
  const initial = listing.title.charAt(0).toUpperCase();

  return (
    <article
      className="group relative flex flex-col gap-3 rounded-2xl border border-line bg-base p-4 text-left transition-all hover:border-purple-500/40 hover:bg-base"
    >
      <div className="flex items-start gap-3">
        <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl bg-raised text-sm font-bold text-fg-soft">
          {initial}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <h3 className="truncate text-sm font-semibold text-fg">
              <button type="button" className="after:absolute after:inset-0" onClick={event => onSelect(listing, event.currentTarget)}>
                {listing.title}
              </button>
            </h3>
            {listing.verified ? (
              <span className="flex-shrink-0 rounded-full border border-ok-bg bg-ok-bg px-1.5 py-0.5 text-[9px] font-medium text-ok">{c.verified}</span>
            ) : (
              <span className="flex-shrink-0 rounded-full border border-warn-bg bg-warn-bg px-1.5 py-0.5 text-[9px] font-medium text-warn">{c.notVerified}</span>
            )}
          </div>
          <p className="mt-0.5 truncate text-[11px] text-fg-muted">{listing.sourceRepo}</p>
        </div>
        <span className="flex-shrink-0 rounded-full border border-purple-500/30 bg-purple-500/15 px-2 py-0.5 text-[9px] font-medium text-purple-200">
          {c.agentuse}
        </span>
      </div>

      <p className="line-clamp-2 text-xs leading-relaxed text-fg-muted">{listing.description}</p>

      <div className="flex flex-wrap items-center gap-1.5">
        {listing.tags.slice(0, 4).map((tag) => (
          <span key={tag} className="max-w-full break-all rounded-md border border-line px-1.5 py-0.5 text-[10px] text-fg-muted">
            {tag}
          </span>
        ))}
      </div>

      <SkillActions {...props} />
    </article>
  );
}

export function SkillDetail({ onClose, onCloseModal, ...props }: SkillProps & {
  onClose: () => void;
  onCloseModal: () => void;
}) {
  const { listing, c } = props;
  const [preview, setPreview] = useState<string | null>(null);
  const [previewState, setPreviewState] = useState<'loading' | 'ready' | 'empty' | 'error'>('loading');

  useEffect(() => {
    let cancelled = false;
    setPreview(null);
    setPreviewState('loading');
    void Promise.resolve()
      .then(() => cancelled ? null : previewSkillMarkdown(listing.name, listing.sourceRepo))
      .then((content) => {
        if (cancelled) return;
        if (content?.trim()) {
          setPreview(content);
          setPreviewState('ready');
        } else {
          setPreview(null);
          setPreviewState('empty');
        }
      })
      .catch(() => {
        if (cancelled) return;
        setPreview(null);
        setPreviewState('error');
      });
    return () => {
      cancelled = true;
    };
  }, [listing.id, listing.name, listing.sourceRepo]);

  return (
    <div className="flex h-full min-w-0 flex-col">
      <div className="flex items-center justify-between border-b border-line px-6 py-4">
        <button
          type="button"
          autoFocus
          onClick={onClose}
          className="flex items-center gap-2 text-xs text-fg-muted transition-colors hover:text-fg"
        >
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M19 12H5M12 19l-7-7 7-7" />
          </svg>
          {c.back}
        </button>
        <div className="flex items-center gap-2">
          <span className={`rounded-full border px-2.5 py-0.5 text-[10px] font-medium ${listing.verified ? 'border-ok-bg bg-ok-bg text-ok' : 'border-warn-bg bg-warn-bg text-warn'}`}>
            {listing.verified ? c.verified : c.notVerified}
          </span>
          <button type="button" aria-label={c.close} onClick={onCloseModal} title={c.close} className="text-2xl leading-none text-fg-muted hover:text-fg-soft">×</button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="flex items-start gap-4">
          <div className="flex h-14 w-14 flex-shrink-0 items-center justify-center rounded-2xl bg-raised text-xl font-bold text-fg-soft">
            {listing.title.charAt(0).toUpperCase()}
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="break-words text-lg font-bold text-fg">{listing.title}</h2>
            <p className="mt-0.5 text-xs text-fg-muted">{listing.id}</p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {listing.tags.map((tag) => (
                <span key={tag} className="rounded-md border border-line px-2 py-0.5 text-[10px] text-fg-muted">
                  {tag}
                </span>
              ))}
            </div>
          </div>
        </div>

        <p className="mt-5 break-words text-sm leading-relaxed text-fg-soft">{listing.description}</p>

        {listing.features.length > 0 && (
          <div className="mt-5">
            <h3 className="mb-3 text-xs font-semibold uppercase tracking-[0.18em] text-fg-muted">{c.features}</h3>
            <ul className="space-y-2">
              {listing.features.map((feat, i) => (
                <li key={i} className="flex items-start gap-2 text-xs text-fg-muted">
                  <span className="mt-0.5 h-1.5 w-1.5 flex-shrink-0 rounded-full bg-purple-400" />
                  {feat}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="mt-5">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-[0.18em] text-fg-muted">{c.preview}</h3>
          {previewState === 'loading' && (
            <p className="text-xs text-fg-muted">{c.previewLoading}</p>
          )}
          {previewState === 'error' && (
            <p className="text-xs text-danger">{c.previewError}</p>
          )}
          {previewState === 'empty' && (
            <p className="text-xs text-fg-muted">{c.previewEmpty}</p>
          )}
          {previewState === 'ready' && preview && (
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-2xl border border-line bg-base p-3 text-[11px] leading-relaxed text-fg-muted">
              {preview}
            </pre>
          )}
        </div>

        <div className="mt-5 rounded-2xl border border-line bg-base p-4">
          <h3 className="text-[10px] font-semibold uppercase tracking-[0.18em] text-fg-muted">{c.repository}</h3>
          <code className="mt-2 block truncate text-[11px] text-fg-muted">{listing.sourceRepo}</code>
        </div>

        {listing.isPlugin && (
          <div className="mt-4 rounded-2xl border border-warn-bg bg-warn-bg p-4">
            <div className="flex items-start gap-2.5">
              <svg className="mt-0.5 h-4 w-4 flex-shrink-0 text-warn" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M12 9v4M12 17h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
              </svg>
              <div className="min-w-0">
                <p className="text-xs font-semibold text-warn">{c.pluginNoticeTitle}</p>
                <p className="mt-1 text-[11px] leading-relaxed text-warn">{c.pluginNoticeDesc}</p>
                <p className="mt-2 text-[11px] text-warn">{c.pluginNoticeHint}</p>
              </div>
            </div>
          </div>
        )}

        <div className="mt-4 flex flex-wrap gap-2">
          {listing.sourceRepo && (
            <a
              href={listing.sourceRepo}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-lg border border-line px-3 py-1.5 text-[10px] font-medium text-fg-muted transition-colors hover:border-purple-500/40 hover:text-purple-200"
            >
              {c.repository}
            </a>
          )}
          {listing.websiteUrl && (
            <a
              href={listing.websiteUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-lg border border-line px-3 py-1.5 text-[10px] font-medium text-fg-muted transition-colors hover:border-purple-500/40 hover:text-purple-200"
            >
              {c.website}
            </a>
          )}
        </div>
      </div>

      <SkillActions {...props} detail />
    </div>
  );
}
