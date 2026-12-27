import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import { clearAppPosters } from '../papr/appChannelHub';
import { appProcessScope, appWorkspaceSignal, queueAppOperation, type AppProcessScope } from '../papr/appWorkspaceLifecycle';
import {
  isPluginApp,
  readAppManifest,
  resolveShowPlacement,
  shouldPersistPluginPosition,
  type OverlayLayout,
  type PluginPlacement,
} from '../papr/pluginSurface';
import {
  layoutsFromChrome,
  parsePluginUiState,
  queueSavePluginUi,
  type PluginChrome,
  type PluginUiState,
} from '../papr/pluginUiStorage';
import { useAgentStore } from './agentStore';

/** 诊断埋点：openedAppId 被清空 = 用户看到「app 自己退出」。把每次变更连同
 * 调用栈落盘，抓住无 UI 操作时的幕后调用者。
 * 注：agentStore 为静态导入（它本就在主 chunk 中，动态导入无分割效果，
 * 只会在构建时产生 INEFFECTIVE_DYNAMIC_IMPORT 告警）；这里仍异步执行，
 * 保证诊断不阻塞主流程。 */
function diagStoreEvent(action: string): void {
  const stack = (new Error().stack ?? '').split('\n').slice(2, 6).join(' <- ');
  queueMicrotask(() => {
    try {
      const workspacePath = useAgentStore.getState().workspacePath;
      if (workspacePath) {
        invoke('log_ui_event', { workspacePath, message: `${action} | ${stack}` }).catch(() => {});
      }
    } catch {
      /* 诊断不影响功能 */
    }
  });
}

export interface AppInstance {
  appId: string;
  title: string;
  icon?: string;
  html: string;
  filePath: string;
  createdAt: number;
  updatedAt: number;
  command?: string;
  args?: string[];
  port?: number;
  pid?: number;
  processScope?: AppProcessScope;
  url?: string;
  manifestJson?: string;
  scope?: 'workspace' | 'global';
  appDir?: string;
}

interface AppRuntimeState {
  apps: AppInstance[];
  activeAppId: string | null;
  openedAppId: string | null;
  pinnedPluginIds: string[];
  overlayLayouts: Record<string, OverlayLayout>;
  pluginChrome: Record<string, PluginChrome>;
  mountSignal: number;
  /** silent=true：冷启动/切换工作区恢复历史 app 时静默挂载，不触发 mountSignal（避免右侧面板自动跳到 App tab）。 */
  mountApp: (
    input: Omit<AppInstance, 'createdAt' | 'updatedAt'> & { createdAt?: number; updatedAt?: number },
    opts?: { silent?: boolean },
  ) => void;
  closeApp: (appId: string) => void;
  selectApp: (appId: string) => void;
  clearApps: () => void;
  openAppModal: (appId: string) => void;
  closeAppModal: () => void;
  enablePlugin: (appId: string, opts?: { silent?: boolean }) => void;
  disablePlugin: (appId: string) => void;
  pinPlugin: (appId: string, opts?: { silent?: boolean }) => void;
  unpinPlugin: (appId: string) => void;
  dockPlugin: (appId: string) => void;
  undockPlugin: (appId: string) => void;
  setOverlayLayout: (appId: string, layout: OverlayLayout) => void;
  persistPluginUi: () => void;
  hydratePluginUi: (state: PluginUiState) => void;
  resetPluginLayout: (appId: string) => void;
  setAppRunning: (appId: string, pid: number, url: string, processScope?: AppProcessScope) => void;
  setAppStopped: (appId: string, options?: { portCleared?: boolean }) => void;
  reloadApp: (appId: string) => void;
}

function omitKey<T>(record: Record<string, T>, appId: string): Record<string, T> {
  if (!(appId in record)) return record;
  const next = { ...record };
  delete next[appId];
  return next;
}

function exclusiveDockChrome(
  chrome: Record<string, PluginChrome>,
  appId: string,
  placement: PluginPlacement,
): Record<string, PluginChrome> {
  const next: Record<string, PluginChrome> = { ...chrome };
  if (placement === 'right') {
    for (const [id, record] of Object.entries(next)) {
      if (id !== appId && record.placement === 'right') {
        next[id] = { ...record, placement: 'float' };
      }
    }
  }
  return next;
}

function pinPluginState(
  state: AppRuntimeState,
  appId: string,
  placementOverride?: PluginPlacement,
): Pick<AppRuntimeState, 'pinnedPluginIds' | 'pluginChrome'> | null {
  const app = state.apps.find((item) => item.appId === appId);
  if (!app || !isPluginApp(app)) return null;
  const previous = state.pluginChrome[appId];
  const placement = placementOverride ?? resolveShowPlacement(readAppManifest(app), previous);
  const alreadyPinned = state.pinnedPluginIds.includes(appId);
  if (
    alreadyPinned
    && previous?.enabled === true
    && previous.visible === true
    && previous.placement === placement
    && placementOverride === undefined
  ) {
    return null;
  }
  const without = state.pinnedPluginIds.filter((id) => id !== appId);
  const nextChrome: Record<string, PluginChrome> = {
    ...state.pluginChrome,
    [appId]: { ...previous, enabled: true, visible: true, placement },
  };
  return {
    pinnedPluginIds: alreadyPinned ? state.pinnedPluginIds : [...without, appId],
    pluginChrome: exclusiveDockChrome(nextChrome, appId, placement),
  };
}

function chromeFromLayout(
  previous: PluginChrome | undefined,
  layout: OverlayLayout,
  enabled: boolean,
  visible: boolean,
): PluginChrome {
  return {
    ...previous,
    enabled,
    visible,
    x: layout.x,
    y: layout.y,
    width: layout.width,
    height: layout.height,
    sizeSource: layout.sizeSource ?? previous?.sizeSource,
  };
}

function chromeForPersist(
  chrome: Record<string, PluginChrome>,
  apps: AppInstance[],
): Record<string, PluginChrome> {
  const result: Record<string, PluginChrome> = {};
  for (const [appId, record] of Object.entries(chrome)) {
    const persistPos = shouldPersistPluginPosition(readAppManifest(apps.find((app) => app.appId === appId)));
    result[appId] = persistPos
      ? record
      : {
          enabled: record.enabled,
          visible: record.visible,
          placement: record.placement,
          width: record.width,
          height: record.height,
          sizeSource: record.sizeSource,
        };
  }
  return result;
}

export const useAppRuntimeStore = create<AppRuntimeState>()((set, get) => ({
  apps: [],
  activeAppId: null,
  openedAppId: null,
  pinnedPluginIds: [],
  overlayLayouts: {},
  pluginChrome: {},
  mountSignal: 0,

  mountApp: (input, opts) => {
    set((state) => {
      const now = Date.now();
      const instance: AppInstance = {
        appId: input.appId,
        title: input.title,
        icon: input.icon,
        html: input.html,
        filePath: input.filePath,
        command: input.command,
        args: input.args,
        port: input.port,
        manifestJson: input.manifestJson,
        scope: input.scope,
        appDir: input.appDir,
        createdAt: input.createdAt ?? now,
        updatedAt: input.updatedAt ?? now,
      };

      const existingIndex = state.apps.findIndex((app) => app.appId === input.appId);
      const nextApps = [...state.apps];
      const previous = nextApps[existingIndex];
      if (previous) {
        instance.scope ??= previous.scope;
        // 同目录的 app_render 热刷新保留运行态。不同来源的同名应用不共享进程。
        if ((instance.scope ?? 'workspace') === (previous.scope ?? 'workspace')
          && (!instance.appDir || !previous.appDir || instance.appDir === previous.appDir)) {
          instance.createdAt = previous.createdAt;
          instance.appDir ??= previous.appDir;
          instance.pid = previous.pid;
          instance.processScope = previous.processScope;
          instance.url = previous.url;
        } else {
          clearAppPosters(input.appId);
        }
        nextApps[existingIndex] = instance;
      } else {
        nextApps.push(instance);
      }

      const isPlugin = isPluginApp({ manifestJson: input.manifestJson });
      return {
        apps: nextApps,
        activeAppId: input.appId,
        openedAppId: isPlugin && state.openedAppId === input.appId ? null : state.openedAppId,
        pinnedPluginIds: !isPlugin && state.pinnedPluginIds.includes(input.appId)
          ? state.pinnedPluginIds.filter(id => id !== input.appId)
          : state.pinnedPluginIds,
        mountSignal: opts?.silent || isPlugin ? state.mountSignal : state.mountSignal + 1,
      };
    });
  },

  closeApp: (appId) => {
    clearAppPosters(appId);
    diagStoreEvent(`closeApp(${appId})`);
    set((state) => {
      const nextApps = state.apps.filter((app) => app.appId !== appId);
      const nextActiveAppId =
        state.activeAppId === appId ? (nextApps[nextApps.length - 1]?.appId ?? null) : state.activeAppId;
      return {
        apps: nextApps,
        activeAppId: nextActiveAppId,
        openedAppId: state.openedAppId === appId ? null : state.openedAppId,
        pinnedPluginIds: state.pinnedPluginIds.filter((id) => id !== appId),
        overlayLayouts: omitKey(state.overlayLayouts, appId),
        pluginChrome: omitKey(state.pluginChrome, appId),
      };
    });
    get().persistPluginUi();
  },

  selectApp: (appId) => {
    set((state) => (state.apps.some((app) => app.appId === appId) ? { activeAppId: appId } : state));
  },

  clearApps: () => {
    diagStoreEvent('clearApps()');
    set({
      apps: [],
      activeAppId: null,
      openedAppId: null,
      pinnedPluginIds: [],
      overlayLayouts: {},
      pluginChrome: {},
    });
  },

  openAppModal: (appId) => {
    const app = get().apps.find((item) => item.appId === appId);
    if (!app) return;
    if (isPluginApp(app)) {
      diagStoreEvent(`openAppModal(${appId})→pinPlugin`);
      get().pinPlugin(appId);
      return;
    }
    diagStoreEvent(`openAppModal(${appId})`);
    set({ openedAppId: appId });
  },

  closeAppModal: () => {
    diagStoreEvent('closeAppModal()');
    set({ openedAppId: null });
  },

  enablePlugin: (appId, opts) => {
    let changed = false;
    set((state) => {
      const app = state.apps.find((item) => item.appId === appId);
      if (!app || !isPluginApp(app)) return state;
      const previous = state.pluginChrome[appId];
      const visible = previous?.visible ?? state.pinnedPluginIds.includes(appId);
      if (previous?.enabled === true && previous.visible === visible) return state;
      changed = true;
      return {
        pluginChrome: {
          ...state.pluginChrome,
          [appId]: { ...previous, enabled: true, visible },
        },
      };
    });
    if (changed && !opts?.silent) get().persistPluginUi();
  },

  disablePlugin: (appId) => {
    let changed = false;
    set((state) => {
      const previous = state.pluginChrome[appId];
      const pinned = state.pinnedPluginIds.includes(appId);
      if (!pinned && previous?.enabled === false && previous.visible === false) return state;
      changed = true;
      return {
        pinnedPluginIds: state.pinnedPluginIds.filter((id) => id !== appId),
        pluginChrome: {
          ...state.pluginChrome,
          [appId]: { ...previous, enabled: false, visible: false },
        },
      };
    });
    if (changed) get().persistPluginUi();
  },

  pinPlugin: (appId, opts) => {
    let changed = false;
    set((state) => {
      const next = pinPluginState(state, appId);
      if (!next) return state;
      changed = true;
      return next;
    });
    if (changed && !opts?.silent) get().persistPluginUi();
  },

  unpinPlugin: (appId) => {
    let changed = false;
    set((state) => {
      const previous = state.pluginChrome[appId];
      const pinned = state.pinnedPluginIds.includes(appId);
      if (!pinned && previous?.visible === false) return state;
      changed = true;
      return {
        pinnedPluginIds: state.pinnedPluginIds.filter((id) => id !== appId),
        pluginChrome: {
          ...state.pluginChrome,
          [appId]: {
            ...previous,
            enabled: previous?.enabled ?? true,
            visible: false,
          },
        },
      };
    });
    if (changed) get().persistPluginUi();
  },

  dockPlugin: (appId) => {
    let changed = false;
    set((state) => {
      const next = pinPluginState(state, appId, 'right');
      if (!next) return state;
      changed = true;
      return next;
    });
    if (changed) get().persistPluginUi();
  },

  undockPlugin: (appId) => {
    let changed = false;
    set((state) => {
      const app = state.apps.find((item) => item.appId === appId);
      if (!app || !isPluginApp(app)) return state;
      const previous = state.pluginChrome[appId];
      if (previous?.placement === 'float' && state.pinnedPluginIds.includes(appId)) return state;
      const next = pinPluginState(state, appId, 'float');
      if (!next) return state;
      changed = true;
      return next;
    });
    if (changed) get().persistPluginUi();
  },

  setOverlayLayout: (appId, layout) => {
    set((state) => {
      if (!state.pinnedPluginIds.includes(appId)) return state;
      const previous = state.pluginChrome[appId];
      const enabled = previous?.enabled ?? true;
      return {
        overlayLayouts: { ...state.overlayLayouts, [appId]: layout },
        pluginChrome: {
          ...state.pluginChrome,
          [appId]: chromeFromLayout(previous, layout, enabled, true),
        },
      };
    });
  },

  persistPluginUi: () => {
    // 同步捕获项目和布局，避免微任务等到切换后才把空布局写入下一项目。
    const workspacePath = useAgentStore.getState().workspacePath;
    if (!workspacePath) return;
    const { pluginChrome, apps } = get();
    void queueSavePluginUi(workspacePath, {
      chrome: chromeForPersist(pluginChrome, apps),
    }).catch((error) => console.warn('[CodePapr] 插件布局保存失败:', error));
  },

  hydratePluginUi: (state) => {
    const parsed = parsePluginUiState(state);
    set({
      pluginChrome: parsed.chrome,
      overlayLayouts: layoutsFromChrome(parsed.chrome),
    });
  },

  resetPluginLayout: (appId) => {
    set((state) => {
      const previous = state.pluginChrome[appId];
      const enabled = previous?.enabled ?? state.pinnedPluginIds.includes(appId);
      const visible = previous?.visible ?? state.pinnedPluginIds.includes(appId);
      return {
        overlayLayouts: omitKey(state.overlayLayouts, appId),
        pluginChrome: {
          ...state.pluginChrome,
          [appId]: { enabled, visible, placement: previous?.placement },
        },
      };
    });
    get().persistPluginUi();
  },

  setAppRunning: (appId, pid, url, processScope = appProcessScope(useAgentStore.getState().workspacePath)) => {
    set((state) => ({
      apps: state.apps.map((app) =>
        app.appId === appId ? { ...app, pid, url, processScope } : app
      ),
    }));
  },

  setAppStopped: (appId, options) => {
    diagStoreEvent(`setAppStopped(${appId})`);
    set((state) => ({
      apps: state.apps.map((app) =>
        app.appId === appId ? { ...app, pid: undefined, url: undefined, processScope: undefined } : app
      ),
    }));
    if (!options?.portCleared) {
      const lifetime = appWorkspaceSignal();
      const stopped = get().apps.find((app) => app.appId === appId);
      void queueAppOperation(appId, async () => {
        if (lifetime.aborted || !stopped || !get().apps.includes(stopped)) return;
        await invoke('unregister_app_backend_port', { appId }).catch(() => undefined);
      });
    }
  },

  reloadApp: (appId) => {
    set((state) => ({
      apps: state.apps.map((app) =>
        app.appId === appId ? { ...app, updatedAt: Math.max(Date.now(), app.updatedAt + 1) } : app
      ),
    }));
  },
}));
