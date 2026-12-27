import { useMemo, useRef, useState } from 'react';
import { useAgentStore } from '../store/agentStore';
import type { PaprAppListing } from '../utils/marketAppTypes';
import { DangerConfirmDialog } from './DangerConfirmDialog';
import { copy, listingTitle } from './AppMarketModalCopy';
import { filterMarketListings } from './AppMarketModalFilter';
import { AppListingCard, AppDetail } from './AppMarketModalViews';
import { useSettingsDialog } from './settings/useSettingsDialog';
import { useMarketCatalog } from './appMarket/useMarketCatalog';
import { useMarketOperations } from './appMarket/useMarketOperations';
import { scopeLabel } from './appMarket/MarketActions';

export interface AppMarketModalProps {
  onClose: () => void;
}

export function AppMarketModal({ onClose }: AppMarketModalProps) {
  const workspacePath = useAgentStore((s) => s.workspacePath) || '';
  // A previous project's pending dialog, network response or toast must never act on this one.
  return <Market key={workspacePath} workspacePath={workspacePath} onClose={onClose} />;
}

const iconButton = 'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-fg-muted hover:bg-hover hover:text-fg';

function Market({ workspacePath, onClose }: AppMarketModalProps & { workspacePath: string }) {
  const lang = useAgentStore((s) => s.settings.lang);
  const c = copy(lang);
  const catalog = useMarketCatalog(workspacePath);
  const operations = useMarketOperations(workspacePath, lang, c, catalog.refreshInstalled, onClose);
  const { pending, setPending, executing } = operations;
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<'all' | 'plugin' | 'app'>('all');
  const [tag, setTag] = useState<string | null>(null);
  const [selectedId, select] = useState<string>();
  const opener = useRef<HTMLButtonElement>();
  const tags = useMemo(() => [...new Set(catalog.listings.flatMap((app) => app.tags))].sort(), [catalog.listings]);
  const selectedTag = tag && tags.includes(tag) ? tag : null;
  const results = useMemo(() => filterMarketListings(catalog.listings, kind, selectedTag, query, lang),
    [catalog.listings, kind, selectedTag, query, lang]);
  const selected = !catalog.error && !catalog.loading && results.find((item) => item.id === selectedId);
  const back = () => {
    select(undefined);
    const target = opener.current;
    requestAnimationFrame(() => {
      if (target?.isConnected) target.focus({ preventScroll: true });
    });
  };
  const { titleId, dialogProps } = useSettingsDialog(selected ? back : onClose);
  const props = (app: PaprAppListing) => ({ ...catalog.status(app), ...operations.actions(app) });
  const filters = { all: c.filterAll, app: c.filterApps, plugin: c.filterPlugins };

  return (
    <div {...dialogProps} className="fixed inset-0 z-50 flex items-center justify-center bg-overlay p-3 backdrop-blur-sm">
      <div className="flex h-[88vh] w-[94vw] max-w-5xl flex-col overflow-hidden rounded-2xl border border-line bg-base shadow-2xl">
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-4 py-4 sm:px-6">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id={titleId} className="text-base font-semibold text-fg">{c.title}</h2>
              <span className="rounded-md bg-raised px-2 py-1 text-[11px] text-fg-muted">{c.appsRegistry}</span>
            </div>
            <p className="mt-1 text-xs text-fg-muted max-sm:hidden">{c.subtitle}</p>
          </div>
          <div className="flex gap-1">
            <button type="button" aria-label={c.refresh} title={c.refresh} disabled={catalog.loading}
              className={iconButton} onClick={() => { select(undefined); void catalog.refresh(true); }}>↻</button>
            <button type="button" aria-label={c.close} title={c.close} onClick={onClose} className={iconButton}>✕</button>
          </div>
        </header>
        <div className={`flex shrink-0 flex-wrap items-center gap-3 border-b border-line px-4 py-3 sm:px-6 ${
          selected ? 'max-md:hidden' : ''
        }`}>
          <div className="flex flex-wrap rounded-lg border border-line p-0.5">
            {(['all', 'app', 'plugin'] as const).map((value) => (
              <button key={value} type="button" aria-pressed={kind === value}
                onClick={() => { setKind(value); select(undefined); }}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                  kind === value ? 'bg-accent-bg text-accent-text' : 'text-fg-muted hover:text-fg'
                }`}>{filters[value]}</button>
            ))}
          </div>
          {tags.length > 0 && (
            <select value={selectedTag || ''} aria-label={c.tags}
              onChange={(event) => { setTag(event.target.value || null); select(undefined); }}
              className="max-w-44 rounded-lg border border-line bg-input px-2 py-2 text-xs text-fg">
              <option value="">{c.allTags} · {c.tags}</option>
              {tags.map((item) => <option key={item} value={item}>{item}</option>)}
            </select>
          )}
          <div className="relative ml-auto w-full min-w-0 sm:w-60">
            <input type="text" aria-label={c.searchApps} placeholder={c.searchApps} value={query}
              onChange={(event) => { setQuery(event.target.value); select(undefined); }}
              className="w-full rounded-lg border border-line bg-input py-2 pl-3 pr-9 text-xs text-fg focus:border-accent" />
            {query && (
              <button type="button" aria-label={c.clearSearch} className={iconButton + ' absolute right-0.5 top-0.5'}
                onClick={() => { setQuery(''); select(undefined); }}>×</button>
            )}
          </div>
        </div>
        <div className="flex min-h-0 flex-1">
          {catalog.loading ? (
            <p role="status" className="m-auto text-sm text-fg-muted">{c.loading}</p>
          ) : catalog.error ? (
            <div className="m-auto max-w-md p-4 text-center">
              <p role="alert" className="select-text break-words text-sm text-danger">{c.error} {catalog.error}</p>
              <button type="button" className="mt-4 rounded-lg bg-accent-bg px-4 py-2 text-sm text-accent-text"
                onClick={() => { void catalog.refresh(true); }}>{c.retry}</button>
            </div>
          ) : !results.length ? (
            <p className="m-auto text-sm text-fg-muted">{c.empty}</p>
          ) : (
            <div className={`thin-scrollbar grid min-w-0 flex-1 grid-cols-[repeat(auto-fit,minmax(min(100%,17rem),1fr))] content-start gap-4 overflow-y-auto bg-deep p-4 sm:p-5 ${
              selected ? 'max-md:hidden' : ''
            }`}>
              {results.map((app) => (
                <AppListingCard key={app.id} {...props(app)} selected={app.id === selectedId}
                  onSelect={(item, button) => { opener.current = button; select(item.id); }} />
              ))}
            </div>
          )}
          {selected && <AppDetail key={selected.id} {...props(selected)} onClose={back} />}
        </div>
        {operations.notice && (
          <div role="status" className="border-t border-line bg-ok-bg px-5 py-3 text-xs text-fg">{operations.notice}</div>
        )}
      </div>
      {pending && (
        <DangerConfirmDialog
          title={c.uninstallConfirm(
            listingTitle(pending.listing, lang) + ' · ' + scopeLabel(pending.scope, c),
            pending.listing.kind === 'plugin',
          )}
          warning={pending.keepData ? c.uninstallKeepDataBody : c.uninstallConfirmBody}
          confirmLabel={c.uninstallConfirmAction} cancelLabel={c.uninstallConfirmCancel}
          executing={executing} executingLabel={c.uninstalling}
          onConfirm={operations.confirm} onCancel={operations.cancel}
        >
          <label className="flex items-center gap-2 text-sm text-fg">
            <input type="checkbox" checked={pending.keepData} disabled={executing}
              onChange={(event) => setPending({ ...pending, keepData: event.target.checked })} />
            {c.uninstallKeepData}
          </label>
        </DangerConfirmDialog>
      )}
    </div>
  );
}
