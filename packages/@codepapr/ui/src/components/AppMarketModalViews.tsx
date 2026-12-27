import { useId, useLayoutEffect, useRef } from 'react';
import type { PaprAppListing } from '../utils/marketAppTypes';
import { listingTitle, listingDescription } from './AppMarketModalCopy';
import { MarketActions, type ListingProps } from './appMarket/MarketActions';

function ListingHeader({ listing, installedScope, installedScopes, hasUpdate, c, lang }: ListingProps) {
  const workspace = installedScopes?.workspace ?? installedScope === 'workspace';
  const global = installedScopes?.global ?? installedScope === 'global';
  const badge = 'rounded-full bg-info-bg px-2 py-1 text-[11px] font-medium text-info';
  return (
    <span className="flex items-start gap-3 text-left">
      <span aria-hidden="true"
        className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-accent-bg text-2xl text-accent-text">
        {listing.icon || (listing.kind === 'plugin' ? '◫' : '▦')}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block break-words text-sm font-semibold text-fg">{listingTitle(listing, lang)}</span>
        <span className="mt-1 block break-words text-xs text-fg-muted">
          {listing.kind === 'plugin' ? c.plugin : c.app} · v{listing.version} · {listing.author || c.official}
        </span>
        {installedScope && (
          <span className="mt-2 flex flex-wrap gap-1">
            {workspace && <span className={badge}>{c.installedWorkspace}</span>}
            {global && <span className={badge}>{c.installedGlobal}</span>}
            {hasUpdate && <span className="rounded-full bg-ok-bg px-2 py-1 text-[11px] text-ok">{c.updateAvailable}</span>}
          </span>
        )}
      </span>
    </span>
  );
}

interface CardProps extends ListingProps {
  selected?: boolean;
  onSelect: (listing: PaprAppListing, button: HTMLButtonElement) => void;
}

export function AppListingCard({ selected, onSelect, ...props }: CardProps) {
  const { listing, lang, c } = props;
  return (
    <article className={`flex min-w-0 flex-col rounded-xl border bg-raised transition-colors ${
      selected ? 'border-accent ring-1 ring-inset ring-accent' : 'border-line hover:border-line-strong'
    }`}>
      <button type="button" onClick={(event) => onSelect(listing, event.currentTarget)} aria-expanded={!!selected}
        aria-label={c.detail + ' · ' + listingTitle(listing, lang)}
        className="flex min-w-0 flex-1 flex-col gap-3 rounded-xl p-4 text-left focus-visible:outline-accent">
        <ListingHeader {...props} />
        <span className="line-clamp-3 w-full break-words text-xs leading-5 text-fg-soft">
          {listingDescription(listing, lang)}
        </span>
        {listing.tags.length > 0 && (
          <span className="mt-auto flex max-w-full flex-wrap gap-1.5">
            {listing.tags.slice(0, 4).map((tag) => (
              <span key={tag} className="max-w-full truncate rounded-md bg-base px-2 py-1 text-[11px] text-fg-muted">
                {tag}
              </span>
            ))}
          </span>
        )}
      </button>
      <footer className="mx-3 border-t border-line py-3">
        <MarketActions {...props} />
      </footer>
    </article>
  );
}

export function AppDetail({ onClose, ...props }: ListingProps & { onClose: () => void }) {
  const { listing, lang, c } = props;
  const { surface, permissions } = listing;
  const titleId = useId();
  const back = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    back.current?.focus({ preventScroll: true });
  }, []);
  return (
    <aside aria-labelledby={titleId}
      className="flex min-h-0 w-full shrink-0 flex-col border-line bg-base md:w-[45%] md:max-w-sm md:border-l">
      <div className="flex shrink-0 items-center border-b border-line px-4 py-3">
        <button type="button" ref={back} onClick={onClose} className="text-xs font-semibold text-accent-text">
          ← {c.back}
        </button>
      </div>
      <div className="thin-scrollbar min-h-0 flex-1 space-y-5 overflow-y-auto p-5">
        <h3 id={titleId}><ListingHeader {...props} /></h3>
        <p className="select-text whitespace-pre-wrap break-words text-sm leading-relaxed text-fg-soft">
          {listingDescription(listing, lang)}
        </p>
        {surface && (
          <section className="space-y-2 break-words text-xs text-fg-muted">
            <h4 className="font-semibold text-fg">{c.surfaceConfig}</h4>
            <p>{c.type} · {surface.type || 'overlay'}</p>
            {surface.position && <p>{c.position} · {surface.position}</p>}
            {surface.width && surface.height && <p>{c.size} · {surface.width} × {surface.height}px</p>}
          </section>
        )}
        <section className="space-y-2 text-xs leading-5 text-fg-muted">
          <h4 className="font-semibold text-fg">{c.permissions}</h4>
          <p>{c.networkAccess} · {permissions?.network == null ? c.notDeclared : permissions.network ? c.enabled : c.disabled}</p>
          <p>{c.workspaceAccess} · {permissions?.local ? c[permissions.local] : c.notDeclared}</p>
          <p>{c.dataStorage} · {c.storageDesc}</p>
        </section>
      </div>
      <div className="thin-scrollbar max-h-[45%] shrink-0 overflow-y-auto border-t border-line px-5 py-3">
        <MarketActions {...props} detail />
      </div>
    </aside>
  );
}
