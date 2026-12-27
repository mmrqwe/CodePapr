import { useEffect, useState, useCallback, useRef, useMemo } from 'react';
import { errorMessage } from '@codepapr/common';
import { useAgentStore } from '../store/agentStore';
import { filterListings } from '../tools/mcpMarketApi';
import { findInstalledServer, listingToServerConfig } from '../tools/mcpMarketConfig';
import type { MarketMCPListing, RegistryEnvVar } from '../utils/mcpMarketTypes';
import type { McpServerConfig, McpSettings } from '../utils/mcpTypes';
import { getTranslation } from '../utils/i18n';
import { DangerConfirmDialog } from './DangerConfirmDialog';
import { previewMcpServer, type McpPreviewResult } from '../tools/mcpTools';
import { queueSettingsFormSave } from '../utils/settingsFormStorage';
import { saveSettingsAndSyncMcp } from './settings/mcpSettingsDraft';
import { useMcpMarketCatalog } from './useMcpMarketCatalog';
import { mcpMarketCopy as copy } from './settings/mcpMarketCopy';
import { useSettingsDialog } from './settings/useSettingsDialog';

export { isListingInstalled, findInstalledServer, listingToServerConfig } from '../tools/mcpMarketConfig';

interface McpMarketModalProps {
  onClose: () => void;
  mcp?: McpSettings;
  onMcpChange?: (mcp: McpSettings) => void;
}

function TransportIcon({ type }: { type: string }) {
  if (type === 'stdio') {
    return (
      <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <polyline points="4 17 10 11 4 5" />
        <line x1="12" y1="19" x2="20" y2="19" />
      </svg>
    );
  }
  if (type === 'sse' || type === 'streamable-http') {
    return (
      <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
        <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
      </svg>
    );
  }
  return null;
}

function ListingCard({
  listing,
  isInstalled,
  isInstalling,
  onInstall,
  onSelect,
  c,
}: {
  listing: MarketMCPListing;
  isInstalled: boolean;
  isInstalling: boolean;
  onInstall: (listing: MarketMCPListing) => void;
  onSelect: (listing: MarketMCPListing) => void;
  c: ReturnType<typeof copy>;
}) {
  const initial = (listing.title || listing.name).charAt(0).toUpperCase();
  const isRemote = listing.transport.type === 'streamable-http' || listing.transport.type === 'sse';
  const hostname = isRemote && listing.url ? (() => { try { return new URL(listing.url).hostname; } catch { return ''; } })() : '';
  const cardGlow = 'hover:border-info-bg';

  return (
    <article
      className={`group relative flex flex-col gap-3 rounded-2xl border border-line bg-base p-4 text-left transition-all ${cardGlow} hover:bg-base`}
    >
      <div className="flex items-start gap-3">
        <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl bg-raised text-sm font-bold text-fg-soft">
          {listing.iconUrl ? (
            <img src={listing.iconUrl} alt="" className="h-8 w-8 rounded-lg object-contain" />
          ) : (
            initial
          )}
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-semibold text-fg">
            <button type="button" className="after:absolute after:inset-0" onClick={() => onSelect(listing)}>
              {listing.title}
            </button>
          </h3>
          <p className="mt-0.5 truncate text-[11px] text-fg-muted">
            {hostname || listing.name}
          </p>
        </div>
        {listing.verified && (
          <svg className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-info" viewBox="0 0 24 24" fill="currentColor">
            <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10 10-4.5 10-10S17.5 2 12 2zm-2 15l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z" />
          </svg>
        )}
      </div>

      <p className="line-clamp-3 text-xs leading-relaxed text-fg-muted">{listing.description}</p>

      <div className="flex flex-wrap items-center gap-1.5">
        <span className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${
          isRemote
            ? 'border-ok-bg bg-ok-bg text-ok'
            : 'border-line text-fg-muted'
        }`}>
          <TransportIcon type={listing.transport.type} />
          {isRemote ? c.remote : listing.transport.type}
        </span>
        {hostname && (
          <span className="inline-flex items-center gap-1 rounded-md border border-line px-1.5 py-0.5 text-[10px] text-fg-muted">
            {hostname}
          </span>
        )}
        {listing.categories.slice(0, 2).map((cat) => (
          <span key={cat} className="inline-flex items-center gap-1 rounded-md border border-line px-1.5 py-0.5 text-[10px] text-fg-muted">
            {cat}
          </span>
        ))}
      </div>

      <div className="relative mt-auto flex items-center justify-between border-t border-line pt-2.5">
        {listing.useCount > 0 && (
          <span className="text-[10px] text-fg-dim">{listing.useCount.toLocaleString()} {c.byCount}</span>
        )}
        {listing.useCount <= 0 && <span />}
        {isInstalled ? (
          <span className="rounded-lg bg-ok-bg px-3 py-1.5 text-[10px] font-semibold text-ok">{c.installedBadge}</span>
        ) : isInstalling ? (
          <span className="rounded-lg bg-slate-500/20 px-3 py-1.5 text-[10px] font-semibold text-fg-soft">
            <svg className="mr-1 inline h-3 w-3 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3">
              <circle cx="12" cy="12" r="10" opacity="0.25" />
              <path d="M22 12a10 10 0 0 0-10-10" opacity="0.9" />
            </svg>
            {c.installing}
          </span>
        ) : (
          <button
            type="button"
            onClick={() => onInstall(listing)}
            className="rounded-lg bg-info-bg px-3 py-1.5 text-[10px] font-semibold text-info transition-colors hover:bg-info-bg"
          >
            {c.install}
          </button>
        )}
      </div>
    </article>
  );
}

function ListingDetail({
  listing,
  isInstalled,
  isInstalling,
  isUninstalling,
  onInstall,
  onUninstall,
  onClose,
  onCloseModal,
  c,
}: {
  listing: MarketMCPListing;
  isInstalled: boolean;
  isInstalling: boolean;
  isUninstalling: boolean;
  onInstall: (listing: MarketMCPListing) => void;
  onUninstall: (listing: MarketMCPListing) => void;
  onClose: () => void;
  onCloseModal: () => void;
  c: ReturnType<typeof copy>;
}) {
  const isRemote = listing.transport.type === 'streamable-http' || listing.transport.type === 'sse';
  const hostname = isRemote && listing.url ? (() => { try { return new URL(listing.url).hostname; } catch { return ''; } })() : '';

  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewResult, setPreviewResult] = useState<McpPreviewResult | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const previewPending = useRef(false);

  const handlePreview = useCallback(async () => {
    if (!listing.url || !listing.transport || previewPending.current) return;
    previewPending.current = true;
    setPreviewLoading(true);
    setPreviewError(null);
    setPreviewResult(null);
    try {
      const result = await previewMcpServer(listing.url, listing.transport.type, 30);
      if (result.success) setPreviewResult(result);
      else setPreviewError(result.message || c.previewFailed);
    } catch (e) {
      setPreviewError(e instanceof Error ? e.message : String(e));
    } finally {
      previewPending.current = false;
      setPreviewLoading(false);
    }
  }, [listing.url, listing.transport, c.previewFailed]);

  useEffect(() => {
    if (isRemote && listing.url && !listing.needsManualConfig) {
      void handlePreview();
    }
  }, [listing.id, isRemote, listing.url, listing.needsManualConfig, handlePreview]);

  const isAuthRequired = previewError && /auth required|unauthorized|401/i.test(previewError);
  const previewDone = !previewLoading && (previewResult || previewError);

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b border-line px-6 py-4">
        <button
          type="button"
          onClick={onClose}
          className="flex items-center gap-2 text-xs text-fg-muted transition-colors hover:text-fg"
        >
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M19 12H5M12 19l-7-7 7-7" />
          </svg>
          {c.back}
        </button>
        <button onClick={onCloseModal} title={c.close} aria-label={c.close} className="text-2xl leading-none text-fg-muted hover:text-fg-soft">×</button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="flex items-start gap-4">
          <div className="flex h-14 w-14 flex-shrink-0 items-center justify-center rounded-2xl bg-raised text-xl font-bold text-fg-soft">
            {listing.iconUrl ? (
              <img src={listing.iconUrl} alt="" className="h-12 w-12 rounded-xl object-contain" />
            ) : (
              (listing.title || listing.name).charAt(0).toUpperCase()
            )}
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="text-lg font-bold text-fg">{listing.title}</h2>
            <p className="mt-0.5 text-xs text-fg-muted">{listing.name}</p>
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <span className="rounded-md border border-line px-2 py-0.5 text-[10px] text-fg-muted">
                v{listing.version}
              </span>
              <span className="rounded-md border border-line px-2 py-0.5 text-[10px] text-fg-muted">
                {listing.registryType}
              </span>
              <span className="rounded-md border border-line px-2 py-0.5 text-[10px] text-fg-muted">
                {listing.runtimeHint}
              </span>
            </div>
          </div>
        </div>

        <p className="mt-5 text-sm leading-relaxed text-fg-soft">{listing.description}</p>

        {isRemote && (
          <div className="mt-4">
            {/* Status badge */}
            {previewLoading && (
              <div className="inline-flex items-center gap-2 rounded-lg border border-slate-600 bg-slate-800/50 px-3 py-1.5 text-[11px] text-fg-soft">
                <svg className="h-3.5 w-3.5 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3">
                  <circle cx="12" cy="12" r="10" opacity="0.25" />
                  <path d="M22 12a10 10 0 0 0-10-10" opacity="0.9" />
                </svg>
                {c.previewChecking}
              </div>
            )}
            {previewDone && previewResult && (
              <div className="inline-flex items-center gap-2 rounded-lg border border-ok-bg bg-ok-bg px-3 py-1.5 text-[11px] font-medium text-ok">
                <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" />
                </svg>
                {c.previewAvailable.replace('{count}', String(previewResult.toolCount))}
              </div>
            )}
            {previewDone && isAuthRequired && (
              <div className="inline-flex items-center gap-2 rounded-lg border border-danger-bg bg-danger-bg px-3 py-1.5 text-[11px] font-medium text-danger">
                <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <rect x="3" y="11" width="18" height="11" rx="2" />
                  <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                </svg>
                {c.previewAuthRequired}
              </div>
            )}
            {previewDone && previewError && !isAuthRequired && (
              <div className="inline-flex items-center gap-2 rounded-lg border border-warn-bg bg-warn-bg px-3 py-1.5 text-[11px] font-medium text-warn">
                <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <circle cx="12" cy="12" r="10" />
                  <path d="M12 8v4M12 16h.01" />
                </svg>
                {c.previewFailed}
              </div>
            )}

            {/* Retry button for failed previews */}
            {previewDone && previewError && (
              <button
                type="button"
                onClick={handlePreview}
                className="ml-2 text-[10px] text-fg-muted underline transition-colors hover:text-fg-soft"
              >
                {c.retry}
              </button>
            )}

            {/* Tool list */}
            {previewResult && previewResult.tools.length > 0 && (
              <div className="mt-3 rounded-xl border border-line bg-base">
                <div className="max-h-[240px] overflow-y-auto p-2">
                  {previewResult.tools.map((tool) => (
                    <div key={tool.name} className="rounded-lg px-3 py-2 transition-colors hover:bg-base">
                      <code className="text-xs font-semibold text-info">{tool.name}</code>
                      {tool.description && (
                        <p className="mt-0.5 text-[11px] leading-relaxed text-fg-muted">{tool.description}</p>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Links */}
        {(listing.websiteUrl || listing.repositoryUrl) && (
          <div className="mt-4 flex flex-wrap gap-2">
            {listing.websiteUrl && (
              <a
                href={listing.websiteUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg border border-info-bg bg-info-bg px-3 py-1.5 text-[11px] font-medium text-info transition-colors hover:bg-info-bg"
              >
                <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <circle cx="12" cy="12" r="10" />
                  <path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
                </svg>
                {c.website}
              </a>
            )}
            {listing.repositoryUrl && (
              <a
                href={listing.repositoryUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-base px-3 py-1.5 text-[11px] font-medium text-fg-soft transition-colors hover:border-line-strong hover:text-fg"
              >
                <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M9 19c-5 1.5-5-2.5-7-3m14 6v-3.87a3.37 3.37 0 0 0-.94-2.61c3.14-.35 6.44-1.54 6.44-7A5.44 5.44 0 0 0 20 4.77 5.07 5.07 0 0 0 19.91 1S18.73.65 16 2.48a13.38 13.38 0 0 0-7 0C6.27.65 5.09 1 5.09 1A5.07 5.07 0 0 0 5 4.77a5.44 5.44 0 0 0-1.5 3.78c0 5.42 3.3 6.61 6.44 7A3.37 3.37 0 0 0 9 18.13V22" />
                </svg>
                {c.repository}
              </a>
            )}
          </div>
        )}

        {/* Configuration Guide */}
        <div className="mt-4 rounded-xl border border-line bg-base p-4">
          <h4 className="mb-2 text-[10px] font-semibold uppercase tracking-[0.18em] text-fg-muted">{c.howToUse}</h4>
          {isRemote && !isAuthRequired && listingToServerConfig(listing).enabled ? (
            <ol className="space-y-1.5 text-[11px] leading-relaxed text-fg-muted">
              <li><span className="text-info">1.</span> {c.guideRemoteReady1}</li>
              <li><span className="text-info">2.</span> {c.guideRemoteReady2}</li>
              <li><span className="text-info">3.</span> {c.guideRemoteReady3}</li>
            </ol>
          ) : isRemote ? (
            <ol className="space-y-1.5 text-[11px] leading-relaxed text-fg-muted">
              <li><span className="text-info">1.</span> {c.guideRemoteAuth1}</li>
              <li><span className="text-info">2.</span> {c.guideRemoteAuth2}</li>
              <li><span className="text-info">3.</span> {c.guideRemoteAuth3}</li>
              <li><span className="text-info">4.</span> {c.guideRemoteAuth4}</li>
              <li><span className="text-info">5.</span> {c.guideRemoteAuth5}</li>
            </ol>
          ) : (
            <ol className="space-y-1.5 text-[11px] leading-relaxed text-fg-muted">
              <li><span className="text-info">1.</span> {c.guideStdio1}</li>
              <li><span className="text-info">2.</span> {c.guideStdio2}</li>
              <li><span className="text-info">3.</span> {c.guideStdio3}</li>
              <li><span className="text-info">4.</span> {c.guideStdio4}</li>
              <li><span className="text-info">5.</span> {c.guideStdio5}</li>
              <li><span className="text-info">6.</span> {c.guideStdio6}</li>
            </ol>
          )}
        </div>

        <div className="mt-5 grid gap-4 sm:grid-cols-2">
          <div className="rounded-2xl border border-line bg-base p-4">
            <h4 className="text-[10px] font-semibold uppercase tracking-[0.18em] text-fg-muted">{c.transport}</h4>
            <p className={`mt-1 text-sm font-medium ${isRemote ? 'text-ok' : 'text-fg'}`}>
              {listing.transport.type}
              {isRemote && <span className="ml-1.5 text-[10px] font-normal text-ok">{c.remoteLabel}</span>}
            </p>
            {hostname && (
              <p className="mt-1 truncate text-[11px] text-fg-muted">{listing.url}</p>
            )}
          </div>
          <div className="rounded-2xl border border-line bg-base p-4">
            <h4 className="text-[10px] font-semibold uppercase tracking-[0.18em] text-fg-muted">{c.category}</h4>
            <p className="mt-1 text-sm text-fg">{listing.categories.join(', ')}</p>
          </div>
        </div>

        {listing.envVars.length > 0 && (
          <div className="mt-4">
            <h3 className="mb-3 text-xs font-semibold uppercase tracking-[0.18em] text-fg-muted">{c.envVars}</h3>
            <div className="space-y-2">
              {listing.envVars.map((ev: RegistryEnvVar) => (
                <div key={ev.name} className="rounded-xl border border-line bg-base px-3 py-2.5">
                  <div className="flex items-center gap-2">
                    <code className="text-sm font-medium text-fg">{ev.name}</code>
                    {ev.isRequired ? (
                      <span className="rounded border border-danger-bg bg-danger-bg px-1.5 py-0.5 text-[9px] font-semibold text-danger">{c.required}</span>
                    ) : (
                      <span className="rounded border border-line px-1.5 py-0.5 text-[9px] text-fg-muted">{c.optional}</span>
                    )}
                    {ev.isSecret && (
                      <span className="rounded border border-warn-bg bg-warn-bg px-1.5 py-0.5 text-[9px] font-semibold text-warn">{c.secret}</span>
                    )}
                  </div>
                  {ev.description && <p className="mt-1 text-[11px] text-fg-muted">{ev.description}</p>}
                  {!ev.isSecret && (ev.value ?? ev.default) && (
                    <p className="mt-1 text-[10px] text-fg-dim">
                      {c.defaultLabel}: <code className="text-fg-muted">{ev.value ?? ev.default}</code>
                    </p>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {listing.command && (
          <div className="mt-4">
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-[0.18em] text-fg-muted">{c.packages}</h3>
            <div className="rounded-xl border border-line bg-base px-3 py-2.5">
              <code className="text-xs text-fg">
                {listing.command} {listing.args}
              </code>
            </div>
          </div>
        )}
      </div>

      <div className="border-t border-line px-6 py-4">
        {listing.needsManualConfig && (
          <div className="mb-3 rounded-xl border border-warn-bg bg-warn-bg px-3 py-2 text-[11px] leading-relaxed text-warn">
            {listing.manualConfigNote || c.manualConfigFallback}
          </div>
        )}
        {isRemote && previewDone && isAuthRequired && !isInstalled && (
          <div className="mb-3 rounded-xl border border-danger-bg bg-danger-bg px-3 py-2 text-[11px] leading-relaxed text-danger">
            ⚠ {c.authInstallWarning}
          </div>
        )}
        {isInstalled ? (
          <div className="flex gap-2">
            <span className="inline-flex flex-1 items-center justify-center rounded-xl bg-ok-bg py-3 text-sm font-semibold text-ok">
              <svg className="mr-2 h-4 w-4" viewBox="0 0 24 24" fill="currentColor">
                <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10 10-4.5 10-10S17.5 2 12 2zm-2 15l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z" />
              </svg>
              {c.installedBadge}
            </span>
            <button
              type="button"
              onClick={() => onUninstall(listing)}
              disabled={isUninstalling}
              className="rounded-xl border border-danger-bg px-4 py-3 text-sm font-semibold text-danger transition-colors hover:bg-danger-bg disabled:opacity-50"
            >
              {isUninstalling ? c.uninstalling : c.uninstall}
            </button>
          </div>
        ) : isInstalling ? (
          <span className="inline-flex w-full items-center justify-center rounded-xl bg-slate-500/15 py-3 text-sm font-semibold text-fg-soft">
            <svg className="mr-2 h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3">
              <circle cx="12" cy="12" r="10" opacity="0.25" />
              <path d="M22 12a10 10 0 0 0-10-10" opacity="0.9" />
            </svg>
            {c.installing}
          </span>
        ) : (
          <button
            type="button"
            onClick={() => onInstall(isAuthRequired ? { ...listing, needsManualConfig: true, manualConfigNote: c.authInstallWarning } : listing)}
            className="flex w-full items-center justify-center rounded-xl border border-info-bg bg-info-bg py-3 text-sm font-semibold text-info transition-colors hover:bg-info-bg"
          >
            {c.addToMyServers}
          </button>
        )}
      </div>
    </div>
  );
}

function SkeletonCard() {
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

export function McpMarketModal({ onClose, mcp: mcpProp, onMcpChange }: McpMarketModalProps) {
  const saving = useRef(false);
  const close = () => { if (!saving.current) onClose(); };
  const { titleId, dialogProps } = useSettingsDialog(close);
  const lang = useAgentStore(s => s.settings.lang);
  const mcp = useAgentStore(s => mcpProp ?? s.settings.mcp);
  const c = copy(lang);
  const t = getTranslation(lang);

  const [searchQuery, setSearchQuery] = useState('');
  const [transportFilter, setTransportFilter] = useState('');
  const [runtimeFilter, setRuntimeFilter] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const { listings, error, isLoading, hasMore, loadPage } = useMcpMarketCatalog(searchQuery);
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState('');
  const mounted = useRef(false);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 与 SkillMarketModal 一致的 toast 统一入口：旧实现裸 setTimeout 无卸载清理，
  // 且连续安装时旧定时器会提前清掉新 toast。
  const showToast = useCallback((message: string) => {
    setToastMessage(message);
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setToastMessage(null);
    }, 6_000);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const filteredListings = useMemo(() => {
    return filterListings(listings, {
      transport: transportFilter,
      runtime: runtimeFilter,
      category: categoryFilter,
    });
  }, [listings, transportFilter, runtimeFilter, categoryFilter]);

  const [installingId, setInstallingId] = useState<string | null>(null);
  const [uninstallingId, setUninstallingId] = useState<string | null>(null);
  const [removal, setRemoval] = useState<{ listing: MarketMCPListing; server: McpServerConfig }>();

  const selectedListing = filteredListings.find(item => item.name === selectedName);
  const installed = useMemo(() => new Map(listings.map(listing => [
    listing.name, findInstalledServer(mcp.servers, listing),
  ])), [listings, mcp.servers]);
  const apply = async (listing: MarketMCPListing, remove: boolean) => {
    if (saving.current) return;
    const match = installed.get(listing.name);
    if (remove && !match) return;
    if (!remove && match) return showToast(c.alreadyInstalledToast.replace('{name}', () => match.name));
    const config = listingToServerConfig(listing);
    const applyTo = (current: McpSettings) => remove
      ? { ...current, servers: current.servers.filter(server => server.id !== match!.id) }
      : {
          ...current, servers: [...current.servers, config],
          enabled: current.enabled || config.enabled,
          exposeTools: current.exposeTools || config.enabled,
        };
    saving.current = true;
    const setPending = remove ? setUninstallingId : setInstallingId;
    setPending(listing.id);
    setSaveError('');
    setToastMessage(null);
    try {
      // 设置面板拥有草稿，在父级保存前不可写全局配置或断开当前连接。
      if (onMcpChange) {
        await onMcpChange(applyTo(mcp));
        if (mounted.current) showToast(c.draftToast.replace('{name}', () => listing.title));
      } else {
        let warning = '';
        await queueSettingsFormSave(async () => {
          const current = useAgentStore.getState().settings.mcp;
          const latest = findInstalledServer(current.servers, listing);
          if (JSON.stringify(latest) !== JSON.stringify(match)) throw new Error(c.serverChanged);
          warning = await saveSettingsAndSyncMcp({ mcp: applyTo(current) });
        });
        if (!mounted.current) return;
        if (warning) return setSaveError(warning);
        const message = remove ? c.uninstalledToast : config.enabled ? c.installEnabledToast : c.installDisabledToast;
        showToast(message.replace('{name}', () => listing.title));
      }
    } catch (err) {
      if (mounted.current) setSaveError(errorMessage(err));
    } finally {
      saving.current = false;
      if (mounted.current) setPending(null);
    }
  };
  const handleInstall = (listing: MarketMCPListing) => void apply(listing, false);
  const handleUninstall = (listing: MarketMCPListing) => {
    const server = installed.get(listing.name);
    if (!server) return;
    setToastMessage(null);
    setRemoval({ listing, server });
  };
  const confirmRemoval = () => {
    if (!removal) return;
    setRemoval(undefined);
    if (JSON.stringify(installed.get(removal.listing.name)) !== JSON.stringify(removal.server)) {
      setSaveError(c.serverChanged);
      return;
    }
    void apply(removal.listing, true);
  };

  return (
    <div {...dialogProps} className="fixed inset-0 z-[60] flex items-center justify-center bg-overlay backdrop-blur-sm">
      <div className="flex h-[90vh] w-[min(96vw,1100px)] flex-col rounded-3xl border border-line bg-raised shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-line px-6 py-4">
          <div className="flex items-center gap-3">
            <h2 id={titleId} className="text-lg font-semibold text-fg">{c.title}</h2>
          </div>
          <button onClick={close} disabled={!!(installingId || uninstallingId)} title={c.close} aria-label={c.close} className="text-2xl leading-none text-fg-muted hover:text-fg-soft">×</button>
        </div>

        {/* Search + Filters */}
        <div className="border-b border-line px-6 py-3">
          <div className="flex items-center gap-3">
            <div className="relative flex-1">
              <svg className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="11" cy="11" r="8" />
                <path d="M21 21l-4.35-4.35" />
              </svg>
              <input
                type="text"
                value={searchQuery}
                aria-label={c.search}
                onChange={(e) => { setSearchQuery(e.target.value); setSelectedName(null); }}
                placeholder={c.search}
                className="w-full rounded-xl border border-line bg-base py-2 pl-9 pr-3 text-sm text-fg placeholder:text-fg-muted focus:border-info focus:outline-none"
              />
            </div>
            <select
              value={transportFilter}
              aria-label={c.transport}
              onChange={(e) => setTransportFilter(e.target.value)}
              className="rounded-xl border border-line bg-base px-3 py-2 text-xs text-fg-soft focus:border-info focus:outline-none"
            >
              <option value="">{c.transport}: {c.all}</option>
              <option value="stdio">stdio</option>
              <option value="sse">SSE</option>
              <option value="streamable-http">Streamable HTTP</option>
            </select>
            <select
              value={runtimeFilter}
              aria-label={c.runtime}
              onChange={(e) => setRuntimeFilter(e.target.value)}
              className="rounded-xl border border-line bg-base px-3 py-2 text-xs text-fg-soft focus:border-info focus:outline-none"
            >
              <option value="">{c.runtime}: {c.all}</option>
              <option value="npx">npx</option>
              <option value="uvx">uvx</option>
              <option value="docker">docker</option>
            </select>
            <select
              value={categoryFilter}
              aria-label={c.category}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="rounded-xl border border-line bg-base px-3 py-2 text-xs text-fg-soft focus:border-info focus:outline-none"
            >
              <option value="">{c.category}: {c.all}</option>
              <option value="search">{c.categorySearch}</option>
              <option value="database">{c.categoryDatabase}</option>
              <option value="custom">{c.categoryCustom}</option>
            </select>
          </div>
        </div>

        {saveError && <p role="alert" className="break-words px-6 py-3 text-xs text-danger">{saveError}</p>}
        {/* Content: Grid + Detail (slide-out) */}
        <div className="relative min-h-0 flex-1 overflow-hidden">
          {/* Main grid */}
          <div className={`h-full overflow-y-auto px-6 py-5 transition-all ${selectedListing ? 'pr-[420px]' : ''}`}>
            {isLoading && listings.length === 0 && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {Array.from({ length: 12 }).map((_, i) => (
                  <SkeletonCard key={i} />
                ))}
              </div>
            )}

            {error && (
              <div role="alert" className="flex flex-col items-center justify-center gap-2 py-4">
                <p className="text-sm text-danger">{c.error}</p>
                <p className="text-xs text-fg-dim">{error}</p>
                <button
                  type="button"
                  onClick={loadPage}
                  className="rounded-xl border border-danger-bg px-4 py-2 text-xs font-medium text-danger transition-colors hover:bg-danger-bg"
                >
                  {c.retry}
                </button>
              </div>
            )}

            {!isLoading && !error && filteredListings.length === 0 && (
              <div className="flex h-64 items-center justify-center">
                <p className="text-sm text-fg-muted">{c.empty}</p>
              </div>
            )}

            {filteredListings.length > 0 && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {filteredListings.map((listing) => (
                  <ListingCard
                    key={listing.name}
                    listing={listing}
                    isInstalled={!!installed.get(listing.name)}
                    isInstalling={installingId === listing.id}
                    onInstall={handleInstall}
                    onSelect={item => setSelectedName(item.name)}
                    c={c}
                  />
                ))}
              </div>
            )}

            {hasMore && !error && (
              <div className="mt-5 flex justify-center pb-4">
                <button
                  type="button"
                  onClick={loadPage}
                  disabled={isLoading}
                  className="rounded-xl border border-line px-6 py-2.5 text-xs font-medium text-fg-muted transition-colors hover:border-info-bg hover:text-info disabled:opacity-50"
                >
                  {isLoading ? c.loading : c.loadMore}
                </button>
              </div>
            )}
          </div>

          {/* Detail slide-out panel */}
          {selectedListing && (
            <div className="absolute right-0 top-0 h-full w-[400px] border-l border-line bg-base">
              <ListingDetail
                key={selectedListing.name}
                listing={selectedListing}
                isInstalled={!!installed.get(selectedListing.name)}
                isInstalling={installingId === selectedListing.id}
                isUninstalling={uninstallingId === selectedListing.id}
                onInstall={handleInstall}
                onUninstall={handleUninstall}
                onClose={() => setSelectedName(null)}
                onCloseModal={close}
                c={c}
              />
            </div>
          )}
        </div>

        {/* Toast */}
        {toastMessage && (
          <div className="absolute bottom-4 left-1/2 -translate-x-1/2 rounded-2xl border border-ok-bg bg-ok-bg px-5 py-3 text-sm text-ok shadow-lg backdrop-blur">
            {toastMessage}
          </div>
        )}
      </div>
      {removal && (
        <DangerConfirmDialog title={c.uninstall} confirmLabel={c.uninstall} cancelLabel={t.cancel}
          warning={(onMcpChange ? t.settingsRemoveMcp : t.settingsRemoveMcpNow)
            .replace('{name}', () => removal.server.name.trim() || removal.server.id)}
          onCancel={() => setRemoval(undefined)} onConfirm={confirmRemoval}
        />
      )}
    </div>
  );
}
