import { useEffect, useRef, useState } from 'react';
import { errorMessage } from '@codepapr/common';
import { appWorkspaceSignal } from '../../papr/appWorkspaceLifecycle';
import { isPluginManifest, readAppManifest } from '../../papr/pluginSurface';
import { useAppRuntimeStore } from '../../store/appRuntimeStore';
import { installMarketApp, uninstallMarketApp } from '../../tools/marketAppInstall';
import type { Lang } from '../../utils/i18n';
import type { AppInstallScope, PaprAppListing } from '../../utils/marketAppTypes';
import { listingTitle, type MarketCopy } from '../AppMarketModalCopy';

interface Removal {
  listing: PaprAppListing;
  scope: AppInstallScope;
  keepData: boolean;
}

export interface MarketFailure {
  operation: 'install' | 'uninstall';
  scope: AppInstallScope;
  message: string;
}

export function useMarketOperations(
  workspacePath: string, lang: Lang | undefined, c: MarketCopy,
  refresh: () => Promise<void>, close: () => void,
) {
  const [pending, setPending] = useState<Removal | null>(null);
  const [notice, setNotice] = useState('');
  const [tasks, setTasks] = useState(new Map<string, MarketFailure>());
  const busy = useRef(new Set<string>());

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 5000);
    return () => clearTimeout(timer);
  }, [notice]);

  function update(id: string, task?: MarketFailure) {
    setTasks((current) => {
      const next = new Map(current);
      if (task) next.set(id, task);
      else next.delete(id);
      return next;
    });
  }

  async function run(listing: PaprAppListing, scope: AppInstallScope, removal?: Removal) {
    const { id } = listing;
    if (busy.current.has(id)) return;
    busy.current.add(id);
    const lifetime = appWorkspaceSignal();
    const operation = removal ? 'uninstall' : 'install';
    update(id, { operation, scope, message: '' });
    setNotice('');
    try {
      const result = removal
        ? await uninstallMarketApp({ appId: id, scope, purgeData: !removal.keepData, workspacePath })
        : await installMarketApp({ listing, scope, workspacePath });
      if (lifetime.aborted) return;
      if (!result.ok) throw new Error(result.error || (removal ? c.uninstallError : c.installError));
      const title = listingTitle(listing, lang);
      const success = removal ? c.uninstallSuccess(title) : c.appInstalledSuccess(title, scope);
      setNotice(result.warnings?.length ? success + ' ' + c.partialInstallWarning(result.warnings) : success);
      await refresh();
      update(id);
    } catch (error) {
      if (!lifetime.aborted) update(id, { operation, scope, message: errorMessage(error) || c.error });
    } finally {
      busy.current.delete(id);
      if (removal) setPending(null);
      if (lifetime.aborted) update(id);
    }
  }

  function open(id: string) {
    const store = useAppRuntimeStore.getState();
    const app = store.apps.find((a) => a.appId === id);
    if (!app || busy.current.has(id)) return;
    if (isPluginManifest(readAppManifest(app))) store.pinPlugin(id);
    else store.openAppModal(id);
    close();
  }

  function actions(listing: PaprAppListing) {
    const task = tasks.get(listing.id);
    return {
      listing, c, lang, workspaceOpen: !!workspacePath,
      isInstalling: task?.operation === 'install' && !task.message,
      isUninstalling: task?.operation === 'uninstall' && !task.message,
      failure: task?.message ? task : undefined,
      onInstall: (app: PaprAppListing, scope: AppInstallScope) => { void run(app, scope); },
      onUninstall: (app: PaprAppListing, scope: AppInstallScope) => {
        if (!busy.current.has(app.id)) setPending({ listing: app, scope, keepData: true });
      },
      onOpenApp: open,
    };
  }

  const executing = !!pending && busy.current.has(pending.listing.id);
  return {
    actions, notice, pending, setPending, executing,
    confirm: () => { if (pending) void run(pending.listing, pending.scope, pending); },
    cancel: () => { if (!executing) setPending(null); },
  };
}
