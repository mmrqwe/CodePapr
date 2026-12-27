import type { AppInstallScope, PaprAppListing } from '../../utils/marketAppTypes';
import type { Lang } from '../../utils/i18n';
import type { MarketCopy } from '../AppMarketModalCopy';
import type { MarketInstalledScopes } from './useMarketCatalog';
import type { MarketFailure } from './useMarketOperations';

export interface ListingProps {
  listing: PaprAppListing;
  installedScope?: AppInstallScope | null;
  installedScopes?: MarketInstalledScopes | null;
  hasUpdate?: boolean;
  installedVersion?: string;
  globalVersion?: string;
  isInstalling: boolean;
  isUninstalling: boolean;
  failure?: MarketFailure;
  canOpen?: boolean;
  onInstall: (listing: PaprAppListing, scope: AppInstallScope) => void;
  onUninstall: (listing: PaprAppListing, scope: AppInstallScope) => void;
  onOpenApp?: (appId: string) => void;
  workspaceOpen: boolean;
  c: MarketCopy;
  lang: Lang | undefined;
}

const primary = 'rounded-lg bg-accent-bg px-3 py-2 text-xs font-semibold text-accent-text hover:bg-hover';
const secondary = 'rounded-lg border border-line px-3 py-2 text-xs font-medium text-fg-soft hover:bg-hover hover:text-fg';
const remove = 'rounded-lg px-2 py-2 text-xs font-medium text-danger hover:bg-danger-bg';

export function scopeLabel(scope: AppInstallScope, c: MarketCopy) {
  return scope === 'global' ? c.installedGlobal : c.installedWorkspace;
}

export function MarketActions({ detail, ...props }: ListingProps & { detail?: boolean }) {
  const {
    c, listing, installedScope, installedScopes, canOpen, hasUpdate, globalVersion, installedVersion,
    failure, onInstall, onUninstall, onOpenApp, workspaceOpen, isInstalling, isUninstalling,
  } = props;
  if (isInstalling || isUninstalling) {
    return <p role="status" className="py-2 text-xs font-medium text-accent-text">
      {isInstalling ? c.installing : c.uninstalling}
    </p>;
  }

  const add = (scope: AppInstallScope) => {
    const title = scope === 'workspace' ? c.installWorkspace : c.installGlobal;
    return (
      <button key={scope} type="button" onClick={() => onInstall(listing, scope)}
        title={title} aria-label={title} className={scope === 'global' && workspaceOpen ? secondary : primary}>
        {detail || !workspaceOpen ? title : c.install + ' · ' + scopeLabel(scope, c)}
      </button>
    );
  };
  const controls = (scope: AppInstallScope) => {
    const suffix = ' · ' + scopeLabel(scope, c);
    const hidden = installedScopes?.workspace && scope === 'global';
    const version = hidden ? globalVersion : installedVersion;
    return (
      <div key={scope} className="flex flex-wrap items-center gap-1.5">
        {detail && <div className="mr-auto text-xs text-fg-muted">
          {scopeLabel(scope, c)} {version && <span title={c.current}>v{version}</span>}
        </div>}
        <button type="button" onClick={() => onInstall(listing, scope)}
          title={c.update + suffix} className={hasUpdate && !hidden ? primary : secondary}>{c.update}</button>
        <button type="button" onClick={() => onUninstall(listing, scope)} title={c.uninstall + suffix}
          aria-label={c.uninstall + suffix} className={remove}>{c.uninstall}</button>
      </div>
    );
  };

  return (
    <div className="space-y-2">
      {failure && (
        <div role="alert" className="flex items-center gap-2 rounded-lg bg-danger-bg p-2 text-xs text-fg">
          <span className="min-w-0 flex-1 select-text break-words">
            {scopeLabel(failure.scope, c)} · {failure.message}
          </span>
          <button type="button" className={secondary} onClick={() =>
            (failure.operation === 'uninstall' ? onUninstall : onInstall)(listing, failure.scope)
          }>{c.retry}</button>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        {installedScope && canOpen && onOpenApp && (
          <button type="button" onClick={() => onOpenApp(listing.id)} className={primary + ' mr-auto'}>
            {listing.kind === 'plugin' ? c.pinPlugin : c.openApp}
          </button>
        )}
        {!installedScope && add('global')}
        {!installedScope && workspaceOpen && add('workspace')}
        {installedScope && !detail && controls(installedScope)}
      </div>
      {installedScope && detail && (
        <section className="space-y-2">
          <h4 className="text-xs font-medium text-fg">{c.copies}</h4>
          {controls(installedScope)}
          {installedScope === 'workspace' && installedScopes?.global && controls('global')}
          {workspaceOpen && !(installedScopes?.global && installedScopes.workspace) && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-fg-muted">{c.other}</span>
              {add(installedScope === 'global' ? 'workspace' : 'global')}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
