import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { errorMessage } from '@codepapr/common';
import type { DiscoveredApp } from '../../papr/discoveredApps';
import { useAppRuntimeStore } from '../../store/appRuntimeStore';
import { fetchMarketAppListings } from '../../tools/marketAppApi';
import { effectiveInstalledVersion, emptyAppsLock, loadAppsLock } from '../../utils/appsLock';
import type { AppInstallScope, PaprAppListing } from '../../utils/marketAppTypes';
import { isMarketUpdateAvailable } from '../../utils/marketAppVersion';

export interface MarketInstalledScopes {
  global: boolean;
  workspace: boolean;
}

interface Installation {
  scope: AppInstallScope;
  copies: MarketInstalledScopes;
  manifest?: string | null;
  globalManifest?: string | null;
}

function scan(workspacePath: string) {
  return invoke<DiscoveredApp[]>('scan_workspace_apps', { workspacePath });
}

// The native scan merges same-id copies, so include a global-only scan when a project is open.
async function scanInstallations(workspacePath: string) {
  const [merged, globals] = await Promise.all([scan(workspacePath), workspacePath ? scan('') : []]);
  const global = new Map(globals.map((app) => [app.app_id, app]));
  const result = new Map<string, Installation>();
  for (const app of merged) {
    const scope = app.scope ?? (workspacePath ? 'workspace' : 'global');
    result.set(app.app_id, {
      scope, manifest: app.manifest_json, globalManifest: global.get(app.app_id)?.manifest_json,
      copies: { workspace: scope === 'workspace', global: scope === 'global' || global.has(app.app_id) },
    });
  }
  return result;
}

export function useMarketCatalog(workspacePath: string) {
  const [listings, setListings] = useState<PaprAppListing[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [installed, setInstalled] = useState<Map<string, Installation>>();
  const [lock, setLock] = useState(emptyAppsLock);
  const apps = useAppRuntimeStore((s) => s.apps);
  const runtime = useMemo(() => new Map(apps.map((app) => [app.appId, app])), [apps]);
  const generation = useRef(0);
  const invalidate = useCallback(() => ++generation.current, []);
  const request = useRef<AbortController>();

  const refreshInstalled = useCallback(async () => {
    const ticket = invalidate();
    const [disk, records] = await Promise.all([
      scanInstallations(workspacePath).catch(() => undefined),
      loadAppsLock(invoke, workspacePath),
    ]);
    if (ticket !== generation.current) return;
    setInstalled(disk);
    setLock(records);
  }, [workspacePath, invalidate]);

  const refresh = useCallback(async (forceRefresh = false) => {
    request.current?.abort();
    const current = new AbortController();
    request.current = current;
    setLoading(true);
    setError('');
    void refreshInstalled();
    try {
      const items = await fetchMarketAppListings({ forceRefresh, signal: current.signal });
      if (!current.signal.aborted) setListings(items);
    } catch (err) {
      if (!current.signal.aborted) setError(errorMessage(err));
    } finally {
      if (!current.signal.aborted) setLoading(false);
    }
  }, [refreshInstalled]);

  useEffect(() => {
    void refresh();
    return () => {
      request.current?.abort();
      invalidate();
    };
  }, [refresh, invalidate]);

  function status({ id, version }: PaprAppListing) {
    const disk = installed?.get(id);
    const live = runtime.get(id);
    const scope = disk?.scope ?? (!installed && live ? live.scope ?? 'workspace' : null);
    const record = lock.apps[id];
    const activeVersion = effectiveInstalledVersion(record?.scope === scope ? record : undefined,
      disk?.manifest ?? live?.manifestJson);
    return {
      installedScope: scope,
      installedScopes: disk?.copies,
      hasUpdate: !!scope && isMarketUpdateAvailable(activeVersion, version),
      installedVersion: activeVersion,
      globalVersion: disk?.globalManifest ? effectiveInstalledVersion(undefined, disk.globalManifest) : '',
      canOpen: !!live && (live.scope ?? 'workspace') === scope,
    };
  }

  return { listings, loading, error, refresh, refreshInstalled, status };
}
