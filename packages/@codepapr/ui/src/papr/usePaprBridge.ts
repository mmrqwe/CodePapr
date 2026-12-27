import { useEffect, useLayoutEffect, useCallback, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { PaprManifest } from '@codepapr/types';
import { isPaprMessage, createPaprResponse } from './paprProtocol';
import { loadAppPermissions, usePermissionStore } from './permissionStore';
import { normalizeWorkspaceId } from './projectRecordScope';
import { accessAllows, resolveEffectiveAccess } from './levelGrants';
import { registerAppPoster, flushPendingAppEvents } from './appChannelHub';
import { useAgentStore } from '../store/agentStore';
import { useAppRuntimeStore } from '../store/appRuntimeStore';
import {
  clampOverlayRect,
  defaultOverlayOrigin,
  isPluginManifest,
  overlayFromSetSize,
  overlayToWindowBounds,
  resolveOverlaySurface,
  resolveShowPlacement,
  type PluginWindowBounds,
} from './pluginSurface';
import { getPluginDockSlot } from './pluginDockSlot';
import { useThemeStore } from '../store/themeStore';
import type { ThemeMode } from '../theme/types';
import { pushDebugLog } from '../store/debugLogStore';
import { appOriginFor } from './appIframe';
import { PaprAgentRuns } from './paprAgentRuns';

interface AppDocument {
  source?: Window;
  id?: string;
  ready?: boolean;
  unregister?: () => void;
  pending: Set<string>;
}

interface UsePaprBridgeOptions {
  iframeRef: React.RefObject<HTMLIFrameElement | null>;
  appId: string;
  documentKey?: string;
  manifest: PaprManifest | null;
  /** 应用页面 SDK 执行握手（papr://app-ready）到达时回调。
   *  AppModal 用它区分「协议层错误页」与「真实页面加载成功」。 */
  onAppReady?: (backendUrl?: string) => void;
  /** iframe 内 console / 未捕获错误转发。 */
  onConsole?: (entry: { level: string; message: string; ts: number }) => void;
}

function postToApp(target: Window, appId: string, message: object): boolean {
  try {
    target.postMessage(message, appOriginFor(appId));
    return true;
  } catch (error) {
    // A missing protocol handler can reject an origin during startup.
    // Never retry the message against a less restrictive target.
    pushDebugLog('papr', `Cannot post to app ${appId}: ${String(error)}`);
    return false;
  }
}

export function usePaprBridge({ iframeRef, appId, documentKey, manifest, onAppReady, onConsole }: UsePaprBridgeOptions) {
  const appSettings = usePermissionStore((s) => s.appSettings);
  const loadingPermissions = useRef<Promise<void> | null>(null);
  const [permissionsFailed, setPermissionsFailed] = useState(false);

  const activeAgentRuns = useRef(new PaprAgentRuns());
  const currentDocument = useRef<AppDocument>({ pending: new Set() });

  // A new SDK document can reuse the same iframe and WindowProxy.
  const cancelAllRuns = useCallback(() => {
    const previous = currentDocument.current;
    currentDocument.current = { pending: new Set() };
    previous.unregister?.();
    previous.pending.clear();
    activeAgentRuns.current.cancelAll();
  }, []);

  // Keep access checks in sync with Settings without replacing the iframe.
  useLayoutEffect(() => {
    if (appSettings) return;
    setPermissionsFailed(false);
    const request = new AbortController();
    loadingPermissions.current = loadAppPermissions(request.signal)
      .then(() => undefined, (error) => {
        if (request.signal.aborted) return;
        setPermissionsFailed(true);
        pushDebugLog('papr', `Failed to load application permissions: ${String(error)}`);
      });
    return () => request.abort();
  }, [appSettings, appId, documentKey]);

  const themeId = useThemeStore((s) => s.resolvedThemeId);
  const themeMode = useThemeStore((s) => s.mode);

  // papr://theme 协议 v2：携带 theme id + mode，SDK 按主题设置
  // data-theme/data-mode/.dark；dark 布尔保留向后兼容旧 SDK。
  const postTheme = useCallback(
    (resolvedThemeId: string, mode: ThemeMode, isDark: boolean) => {
      const win = iframeRef.current?.contentWindow;
      if (!win) return;
      postToApp(win, appId, { __papr: true, type: 'papr://theme', payload: { theme: resolvedThemeId, mode, dark: isDark } });
    },
    [appId, iframeRef],
  );

  const postThemeNow = useCallback(() => {
    const state = useThemeStore.getState();
    postTheme(state.resolvedThemeId, state.mode, state.mode === 'dark');
  }, [postTheme]);

  const postWindowBounds = useCallback(
    (bounds: PluginWindowBounds) => {
      const win = iframeRef.current?.contentWindow;
      if (!win) return;
      postToApp(win, appId, { __papr: true, type: 'papr://window.bounds', payload: bounds });
    },
    [appId, iframeRef],
  );

  useEffect(() => {
    postTheme(themeId, themeMode, themeMode === 'dark');
  }, [themeId, themeMode, postTheme]);

  // manifest 走 ref：父组件每次渲染传入新对象（即使内容相同）时，
  // handleMessage 的 identity 不能变——否则订阅 effect 的 cleanup 会把
  // 所有在飞的 app agent 取消（旧实现 appSettings 异步加载就必然触发一次）。
  const manifestRef = useRef(manifest);
  manifestRef.current = manifest;

  // onAppReady 同样走 ref：不得改变 handleMessage identity（同上）。
  const onAppReadyRef = useRef(onAppReady);
  onAppReadyRef.current = onAppReady;
  const onConsoleRef = useRef(onConsole);
  onConsoleRef.current = onConsole;

  const handleMessage = useCallback(
    async (event: MessageEvent) => {
      const source = iframeRef.current?.contentWindow;
      if (!appId || !source || event.source !== source) return;
      const appOrigin = appOriginFor(appId);
      if (event.origin !== appOrigin) return;
      const data = event.data;
      if (!data || typeof data !== 'object' || data.__papr !== true) return;

      // Navigation can keep the same WindowProxy. New SDKs attach a per-page identifier.
      const ready = data.type === 'papr://app-ready';
      const documentId = typeof data.documentId === 'string' ? data.documentId : undefined;
      const previous = currentDocument.current;
      const eventsReady = ready ? data.payload?.eventsReady : undefined;
      // A delayed load notification may only complete its own initial handshake.
      if (eventsReady === true && (!previous.ready || previous.id !== documentId || previous.source !== source)) return;
      if (previous.source && (previous.source !== source ||
          (ready && previous.ready && (!documentId || previous.id !== documentId)))) {
        cancelAllRuns();
      }
      const page = currentDocument.current;
      if (page.id && documentId && page.id !== documentId) return;
      page.source = source;
      page.id ??= documentId;
      const isCurrent = () => currentDocument.current === page && iframeRef.current?.contentWindow === source;
      const post = (message: object) => {
        if (!isCurrent()) return false;
        return postToApp(source, appId, page.id ? { ...message, documentId: page.id } : message);
      };

      if (ready) {
        if (!page.ready) {
          page.ready = true;
          postThemeNow();
          onAppReadyRef.current?.(typeof data.payload?.backendUrl === 'string' ? data.payload.backendUrl : undefined);
        }
        if (page.unregister || eventsReady === false) return;
        // The SDK must be listening before we claim live delivery. Flush older events first.
        page.unregister = registerAppPoster(appId, post);
        flushPendingAppEvents(appId, post);
        return;
      }

      if ((data as { type?: string }).type === 'papr://console') {
        const payload = (data as { payload?: { level?: string; message?: string; ts?: number } }).payload;
        onConsoleRef.current?.({
          level: typeof payload?.level === 'string' ? payload.level : 'log',
          message: typeof payload?.message === 'string' ? payload.message : '',
          ts: typeof payload?.ts === 'number' ? payload.ts : Date.now(),
        });
        return;
      }

      if (!isPaprMessage(data) || !data.reqId || page.pending.has(data.reqId)) return;
      page.pending.add(data.reqId);
      function respond(result?: unknown, error?: { code: string; message: string }) {
        if (page.pending.delete(data.reqId)) post(createPaprResponse(data.reqId, result, error));
      }

      const type = data.type;
      // The owner can always cancel an existing request, even if its manifest has changed.
      if (type === 'papr://agent.cancel') {
        const reqId = (data.payload as { reqId?: string } | undefined)?.reqId;
        if (typeof reqId !== 'string' || !reqId) {
          respond(undefined, { code: 'INVALID_REQUEST', message: 'reqId of the run to cancel is required' });
        } else if (!activeAgentRuns.current.cancel(reqId)) {
          respond(undefined, { code: 'NOT_FOUND', message: `No active agent run with reqId ${reqId}` });
        } else {
          respond({ cancelled: true });
        }
        return;
      }

      if ((type === 'papr://app.info' || type.startsWith('papr://http.')) && !usePermissionStore.getState().appSettings) {
        await loadingPermissions.current;
        if (!isCurrent()) return;
      }

      // A project copy can shadow a global app with the same ID. Only the
      // mounted document's own manifest may describe its access and agents.
      const getManifest = () => manifestRef.current ?? undefined;
      const resolvedManifest = getManifest();
      if (!resolvedManifest) {
        respond(undefined, { code: 'NO_MANIFEST', message: `No manifest loaded for app '${appId}'` });
        return;
      }
      const permissions = resolvedManifest.permissions ?? [];
      const currentSettings = usePermissionStore.getState().appSettings;
      const currentAccess = currentSettings ? resolveEffectiveAccess(
        resolvedManifest, currentSettings, appId, normalizeWorkspaceId(useAgentStore.getState().workspacePath),
      ) : { local: 'none' as const, network: false };

      const hasPermission = (capability: string) => accessAllows(currentAccess, capability, resolvedManifest);

      function deny(capability: string) {
        respond(undefined, {
          code: 'PERMISSION_DENIED',
          message: `Permission denied: '${capability}' (app local=${currentAccess.local}, network=${currentAccess.network})`,
        });
      }

      if (type === 'papr://db.get') {
        if (!hasPermission('storage:read')) return deny('storage:read');
        const key = (data.payload as Record<string, unknown>)?.key;
        if (typeof key !== 'string' || key.length === 0) {
          respond(undefined, { code: 'INVALID_REQUEST', message: 'key must be a non-empty string' });
          return;
        }
        invoke('papr_storage_get', { appId, key })
          .then((result) => respond(result))
          .catch((err) => respond(undefined, { code: 'DB_ERROR', message: String(err) }));
        return;
      }

      if (type === 'papr://db.set') {
        if (!hasPermission('storage:write')) return deny('storage:write');
        const payload = data.payload as Record<string, unknown>;
        const key = payload?.key;
        if (typeof key !== 'string' || key.length === 0) {
          respond(undefined, { code: 'INVALID_REQUEST', message: 'key must be a non-empty string' });
          return;
        }
        let serialized;
        try {
          serialized = JSON.stringify(payload?.value);
        } catch {
          // Structured-clone values can contain cycles or bigint and still resist JSON.
        }
        if (typeof serialized !== 'string') {
          respond(undefined, { code: 'INVALID_REQUEST', message: 'value must be JSON serializable' });
          return;
        }
        if (serialized.length > 1_000_000 || (serialized.length > 333_333 && new TextEncoder().encode(serialized).length > 1_000_000)) {
          respond(undefined, { code: 'INVALID_REQUEST', message: 'value exceeds 1MB size limit' });
          return;
        }
        invoke('papr_storage_set', { appId, key, value: serialized })
          .then(() => respond(null))
          .catch((err) => respond(undefined, { code: 'DB_ERROR', message: String(err) }));
        return;
      }

      if (type === 'papr://db.delete') {
        if (!hasPermission('storage:write')) return deny('storage:write');
        const key = (data.payload as Record<string, unknown>)?.key;
        if (typeof key !== 'string' || key.length === 0) {
          respond(undefined, { code: 'INVALID_REQUEST', message: 'key must be a non-empty string' });
          return;
        }
        invoke('papr_storage_delete', { appId, key })
          .then(() => respond(null))
          .catch((err) => respond(undefined, { code: 'DB_ERROR', message: String(err) }));
        return;
      }

      if (type === 'papr://db.keys') {
        if (!hasPermission('storage:read')) return deny('storage:read');
        invoke<string[]>('papr_storage_keys', { appId })
          .then((keys) => respond(keys))
          .catch((err) => respond(undefined, { code: 'DB_ERROR', message: String(err) }));
        return;
      }

      if (type === 'papr://app.info') {
        const running = useAppRuntimeStore.getState().apps.find((a) => a.appId === appId);
        const runningUrl = running?.url?.replace(/\/$/, '') ?? null;
        const workspaceId = normalizeWorkspaceId(useAgentStore.getState().workspacePath);
        const workspaceName = workspaceId.split(/[/\\]/).pop() || '';
        respond({
          appId,
          name: resolvedManifest.name,
          version: resolvedManifest.version ?? '0.0.0',
          permissions,
          local: currentAccess.local,
          network: currentAccess.network,
          workspaceId,
          workspaceName,
          workspacePath: workspaceId,
          lang: useAgentStore.getState().settings.lang ?? 'zh-CN',
          scope: running?.scope ?? 'workspace',
          backendUrl: runningUrl
            ?? (resolvedManifest.port ? `http://127.0.0.1:${resolvedManifest.port}` : null),
        });
        return;
      }

      if (type === 'papr://window.getBounds' || type === 'papr://window.setSize') {
        if (!isPluginManifest(resolvedManifest)) {
          respond(undefined, {
            code: 'NOT_A_PLUGIN',
            message: 'papr.window is only available on kind:"plugin" overlays',
          });
          return;
        }
        const runtime = useAppRuntimeStore.getState();
        if (!runtime.pinnedPluginIds.includes(appId)) {
          respond(undefined, {
            code: 'NOT_PINNED',
            message: 'plugin overlay is not visible',
          });
          return;
        }
        const docked = resolveShowPlacement(resolvedManifest, runtime.pluginChrome[appId]) === 'right';
        if (docked) {
          const slot = getPluginDockSlot();
          const rect = slot?.getBoundingClientRect();
          const bounds = overlayToWindowBounds({
            x: rect?.x ?? 0,
            y: rect?.y ?? 0,
            width: rect?.width ?? 0,
            height: rect?.height ?? 0,
          });
          if (type === 'papr://window.getBounds') {
            respond(bounds);
            return;
          }
          respond(bounds);
          return;
        }
        const surface = resolveOverlaySurface(resolvedManifest);
        const viewport = { width: window.innerWidth, height: window.innerHeight };
        const stored = runtime.overlayLayouts[appId];
        const current = clampOverlayRect(
          stored ?? defaultOverlayOrigin(surface.position, surface, viewport, 0),
          viewport,
        );
        if (type === 'papr://window.getBounds') {
          respond(overlayToWindowBounds(current));
          return;
        }
        const payload = (data.payload ?? {}) as Record<string, unknown>;
        const width = typeof payload.width === 'number' && Number.isFinite(payload.width) ? payload.width : NaN;
        const height = typeof payload.height === 'number' && Number.isFinite(payload.height) ? payload.height : NaN;
        if (!Number.isFinite(width) || !Number.isFinite(height)) {
          respond(undefined, { code: 'INVALID_REQUEST', message: 'width and height must be finite numbers' });
          return;
        }
        const next = clampOverlayRect(
          overlayFromSetSize(current, { width, height, box: payload.box }),
          viewport,
        );
        runtime.setOverlayLayout(appId, next);
        runtime.persistPluginUi();
        respond(overlayToWindowBounds(next));
        return;
      }

      if (type === 'papr://agent.run') {
        const payload = data.payload as Record<string, unknown> | undefined;
        const agentName = String(payload?.agent ?? payload?.agentName ?? '');
        const task = String(payload?.task ?? '');
        const runtimeModel = typeof payload?.model === 'string' ? payload.model : undefined;
        if (!agentName) {
          respond(undefined, { code: 'INVALID_REQUEST', message: 'agent name is required (use `agent` field)' });
          return;
        }
        if (agentName.length > 64) {
          respond(undefined, { code: 'INVALID_REQUEST', message: 'agent name exceeds 64 character limit' });
          return;
        }
        if (task.length > 200_000) {
          respond(undefined, { code: 'INVALID_REQUEST', message: 'task exceeds 200KB limit' });
          return;
        }
        const capability = `agent:run:${agentName}`;
        if (!hasPermission(capability)) return deny(capability);

        const agentDef = resolvedManifest.agents?.find(a => a.name === agentName);
        if (!agentDef) {
          respond(undefined, { code: 'AGENT_NOT_FOUND', message: `Agent '${agentName}' not found in manifest` });
          return;
        }

        activeAgentRuns.current.start({
          appId, reqId: data.reqId, task, model: runtimeModel,
          definition: agentDef, manifest: getManifest, loadingPermissions: loadingPermissions.current,
          isCurrent, post, respond,
        });
        return;
      }

      if (type === 'papr://http.get') {
        if (!hasPermission('http:get')) return deny('http:get');
        const payload = data.payload as Record<string, unknown> | undefined;
        const url = payload?.url;
        if (typeof url !== 'string' || url.length === 0) {
          respond(undefined, { code: 'INVALID_REQUEST', message: 'url must be a non-empty string' });
          return;
        }
        invoke('papr_http_get', {
          appId,
          url,
          maxBytes: typeof payload?.maxBytes === 'number' ? payload.maxBytes : undefined,
        })
          .then((result) => respond(result))
          .catch((err) => respond(undefined, { code: 'HTTP_ERROR', message: String(err) }));
        return;
      }

      if (type === 'papr://http.post') {
        if (!hasPermission('http:post')) return deny('http:post');
        const payload = data.payload as Record<string, unknown> | undefined;
        const url = payload?.url;
        if (typeof url !== 'string' || url.length === 0) {
          respond(undefined, { code: 'INVALID_REQUEST', message: 'url must be a non-empty string' });
          return;
        }
        invoke('papr_http_post', {
          appId,
          url,
          body: typeof payload?.body === 'string' ? payload.body : '',
          contentType: typeof payload?.contentType === 'string' ? payload.contentType : undefined,
        })
          .then((result) => respond(result))
          .catch((err) => respond(undefined, { code: 'HTTP_ERROR', message: String(err) }));
        return;
      }

      if (type === 'papr://http.request') {
        if (!hasPermission('http:request')) return deny('http:request');
        const payload = data.payload as Record<string, unknown> | undefined;
        const url = payload?.url;
        if (typeof url !== 'string' || url.length === 0) {
          respond(undefined, { code: 'INVALID_REQUEST', message: 'url must be a non-empty string' });
          return;
        }
        const method = typeof payload?.method === 'string' ? payload.method : 'GET';
        const rawHeaders = payload?.headers;
        const headers =
          rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)
            ? Object.fromEntries(
                Object.entries(rawHeaders as Record<string, unknown>).filter(
                  (entry): entry is [string, string] => typeof entry[1] === 'string',
                ),
              )
            : undefined;
        invoke('papr_http_request', {
          appId,
          method,
          url,
          headers,
          body: typeof payload?.body === 'string' ? payload.body : undefined,
          maxBytes: typeof payload?.maxBytes === 'number' ? payload.maxBytes : undefined,
        })
          .then((result) => respond(result))
          .catch((err) => respond(undefined, { code: 'HTTP_ERROR', message: String(err) }));
        return;
      }

      if (type === 'papr://fs.read') {
        if (!hasPermission('fs:read')) return deny('fs:read');
        const payload = data.payload as Record<string, unknown> | undefined;
        const path = payload?.path;
        if (typeof path !== 'string' || path.length === 0) {
          respond(undefined, { code: 'INVALID_REQUEST', message: 'path must be a non-empty string' });
          return;
        }
        invoke('papr_fs_read', {
          appId,
          path,
          maxBytes: typeof payload?.maxBytes === 'number' ? payload.maxBytes : undefined,
          encoding: typeof payload?.encoding === 'string' ? payload.encoding : undefined,
        })
          .then((result) => respond(result))
          .catch((err) => respond(undefined, { code: 'FS_ERROR', message: String(err) }));
        return;
      }

      if (type === 'papr://fs.write') {
        if (!hasPermission('fs:write')) return deny('fs:write');
        const payload = data.payload as Record<string, unknown> | undefined;
        const path = payload?.path;
        if (typeof path !== 'string' || path.length === 0) {
          respond(undefined, { code: 'INVALID_REQUEST', message: 'path must be a non-empty string' });
          return;
        }
        if (typeof payload?.content !== 'string') {
          respond(undefined, { code: 'INVALID_REQUEST', message: 'content must be a string' });
          return;
        }
        invoke('papr_fs_write', {
          appId,
          path,
          content: payload.content,
          encoding: typeof payload?.encoding === 'string' ? payload.encoding : undefined,
        })
          .then(() => respond(null))
          .catch((err) => respond(undefined, { code: 'FS_ERROR', message: String(err) }));
        return;
      }

      if (type === 'papr://fs.exists') {
        if (!hasPermission('fs:read')) return deny('fs:read');
        const payload = data.payload as Record<string, unknown> | undefined;
        const path = payload?.path;
        if (typeof path !== 'string' || path.length === 0) {
          respond(undefined, { code: 'INVALID_REQUEST', message: 'path must be a non-empty string' });
          return;
        }
        invoke('papr_fs_exists', { appId, path })
          .then((result) => respond(result))
          .catch((err) => respond(undefined, { code: 'FS_ERROR', message: String(err) }));
        return;
      }

      if (type === 'papr://fs.list') {
        if (!hasPermission('fs:read')) return deny('fs:read');
        const payload = data.payload as Record<string, unknown> | undefined;
        invoke('papr_fs_list', {
          appId,
          path: typeof payload?.path === 'string' ? payload.path : undefined,
        })
          .then((result) => respond(result))
          .catch((err) => respond(undefined, { code: 'FS_ERROR', message: String(err) }));
        return;
      }

      if (type === 'papr://fs.delete') {
        if (!hasPermission('fs:write')) return deny('fs:write');
        const payload = data.payload as Record<string, unknown> | undefined;
        const path = payload?.path;
        if (typeof path !== 'string' || path.length === 0) {
          respond(undefined, { code: 'INVALID_REQUEST', message: 'path must be a non-empty string' });
          return;
        }
        invoke('papr_fs_delete', {
          appId,
          path,
        })
          .then(() => respond(null))
          .catch((err) => respond(undefined, { code: 'FS_ERROR', message: String(err) }));
        return;
      }

      respond(undefined, {
        code: 'UNKNOWN_TYPE',
        message: `Unknown request type: ${type}`,
      });
    },
    [appId, iframeRef, cancelAllRuns, postThemeNow],
  );

  useLayoutEffect(() => {
    const listener = (event: MessageEvent) => {
      void handleMessage(event).catch(error => pushDebugLog('papr', `App message failed: ${String(error)}`));
    };
    window.addEventListener('message', listener);
    return () => {
      window.removeEventListener('message', listener);
      cancelAllRuns();
    };
  }, [handleMessage, cancelAllRuns, documentKey]);

  return { postThemeNow, postWindowBounds, cancelAllRuns, permissionsFailed: !appSettings && permissionsFailed };
}
