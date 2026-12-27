import { invoke } from '@tauri-apps/api/core';
import { runForegroundCommand } from './runForegroundCommand';
import type { PaprAppSettings } from '@codepapr/types';
import { stopAppBackendInQueue } from '../papr/appBackend';
import {
  appProcessScope, appWorkspaceSignal, queueAppOperation, withAppLaunch, type AppProcessScope,
} from '../papr/appWorkspaceLifecycle';
import { resolveEffectiveAccess, type PaprAccess } from '../papr/levelGrants';
import { loadAppPermissions, usePermissionStore as usePaprPermissionStore } from '../papr/permissionStore';
import { readAppManifest } from '../papr/pluginSurface';
import { normalizeWorkspaceId } from '../papr/projectRecordScope';
import { useAppRuntimeStore } from '../store/appRuntimeStore';
import { pushDebugLog } from '../store/debugLogStore';
import { toast } from '../store/toastStore';
import { platformSandboxWarning } from '../utils/platformSandbox';
import type { BackgroundCommandResult, BackgroundProcessExitInfo } from './workspaceToolHelpers';

export interface AppLaunchTarget {
  appId: string;
  command: string;
  args: string[];
  port: number;
  manifestJson?: string;
}

/** 后端 app 启动核心路径：manifest 两轴沙箱 + 依赖安装 + 端口分配 + spawn + 轮询等待监听 +
 * 失败时捕获进程输出。app_start 工具与应用面板 ▶ 按钮都走这里——
 * 保证无论从哪启动，沙箱权限、校验与诊断行为完全一致。 */
export async function launchAppBackend(
  app: AppLaunchTarget,
  workspacePath: string,
  signal?: AbortSignal,
): Promise<{ pid: number; url: string }> {
  return withAppLaunch(app.appId, signal, async (lifetime, onSpawn, cancel) => {
    // 安装依赖、分配端口或等待进程启动时还没有已登记的 PID，权限同步无法停掉它。
    // 只取消这个应用实际受影响的启动，已生成的子进程由 withAppLaunch 回收。
    const manifest = readAppManifest({ manifestJson: app.manifestJson ?? undefined });
    const workspace = normalizeWorkspaceId(workspacePath);
    const unsubscribe = usePaprPermissionStore.subscribe((current, previous) => {
      if (!previous.appSettings || current.appSettings === previous.appSettings) return;
      if (!current.appSettings) return cancel();
      const before = resolveEffectiveAccess(manifest, previous.appSettings, app.appId, workspace);
      const after = resolveEffectiveAccess(manifest, current.appSettings, app.appId, workspace);
      if (before.local !== after.local || before.network !== after.network) cancel();
    });
    try {
      return await startBackendProcess(app, workspacePath, lifetime, onSpawn);
    } finally {
      unsubscribe();
    }
  }, ({ pid, url, processScope }) => {
    useAppRuntimeStore.getState().setAppRunning(app.appId, pid, url, processScope);
  });
}

async function startBackendProcess(
  app: AppLaunchTarget,
  workspacePath: string,
  signal: AbortSignal,
  onSpawn: (pid: number, scope: AppProcessScope) => void,
): Promise<{ pid: number; url: string; processScope: AppProcessScope }> {
  // 后端沙箱按生效档（manifest ∩ 用户设置）构建：设置收窄后新启动的进程必须跟着收窄。
  const appAccess = await resolveLaunchAccess(app.appId, app.manifestJson, workspacePath, signal);
  signal.throwIfAborted();
  if (appAccess.local !== 'read' && appAccess.local !== 'write') {
    throw new Error(`应用 '${app.appId}' 的 local 访问为 ${appAccess.local}，不允许启动后端服务`);
  }
  // C-5：非 macOS 平台两轴沙箱不生效，收窄档只是纸面承诺——向 UI 推告警。
  const sandboxWarning = platformSandboxWarning({
    network: appAccess.network,
    local: appAccess.local,
  });
  if (sandboxWarning) pushDebugLog('app', `[${app.appId}] ${sandboxWarning}`);

  try {
    // 离线档（network:false）禁止 npm 拉包：Rust 侧 node_modules 缺失时直接报错，
    // 已装则跳过——声明完全离线的本地后端 app 不再被静默放行联网。
    await runForegroundCommand('install_app_npm_deps', {
      workspacePath,
      appId: app.appId,
      allowNetwork: appAccess.network,
    }, signal);
  } catch (err) {
    signal.throwIfAborted();
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`应用 '${app.appId}' 安装依赖失败：${detail}`);
  }

  signal.throwIfAborted();
  const preferred = app.port;
  let port = preferred;
  try {
    port = await invoke<number>('allocate_app_port', { preferred });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`应用 '${app.appId}' 无法分配端口 ${preferred}：${detail}`);
  }

  signal.throwIfAborted();
  const url = `http://127.0.0.1:${port}/`;
  // cwd 必须是 app 目录：manifest args 里的相对脚本（如 "server.js"）相对
  // 该目录解析。用工作区根当 cwd 时 node 会「Cannot find module」秒退，
  // 表现为端口轮询全 refused 的启动失败（math-mentor 事故）。
  // 走 start_app_background_command：由服务端 resolve_app_dir 按 appId 解析目录，
  // global 应用（~/.codepapr/apps/<id>）不再被硬编码成 <ws>/.CodePapr/apps 而启动失败。
  const result = await invoke<BackgroundCommandResult>('start_app_background_command', {
    workspacePath,
    appId: app.appId,
    command: app.command,
    args: app.args,
    previewUrl: url,
    sandbox: {
      network: appAccess.network,
      workspaceWrite: appAccess.local === 'write',
      allowBind: true,
    },
    env: {
      PORT: String(port),
      HOST: '127.0.0.1',
    },
  });

  if (!result.pid) throw new Error(`应用 '${app.appId}' 启动后没有进程 ID`);
  const processScope = appProcessScope(workspacePath, result.startedAt);
  // 请求可能复用了已经启动的进程。失败或取消只能撤销本次新建的进程。
  if (result.started !== false) onSpawn(result.pid, processScope);
  signal.throwIfAborted();
  const log = (message: string) => {
    if (workspacePath) void invoke('log_ui_event', { workspacePath, message }).catch(() => undefined);
  };
  // 进程仍在启动时保留完整的 20 秒等待。退出后直接读取归档诊断，避免误认占用同端口的其他进程。
  const startedAt = Date.now();
  const pollTrace: string[] = [];
  let portTaken = false;
  let portOwnedByUs = false;
  let pollError = '';
  try {
    do {
      await new Promise((resolve) => setTimeout(resolve, 250));
      signal.throwIfAborted();
      const alive = await invoke<boolean>('background_process_alive', { pid: result.pid });
      if (alive === false) break;
      signal.throwIfAborted();
      const { v4, v6 } = await invoke<{ v4: boolean; v6: boolean }>('check_port_available_structured', { port });
      pollTrace.push(`+${Date.now() - startedAt}ms:v4=${v4} v6=${v6}`);
      if (v4 || v6) {
        portTaken = true;
        // 宿主按进程组验证，系统不支持时由宿主回退。IPC 失败则不能报告启动成功。
        signal.throwIfAborted();
        portOwnedByUs = await invoke<boolean>('check_port_owned_by', { port, pid: result.pid });
        break;
      }
    } while (Date.now() - startedAt < 20_000);
  } catch (error) {
    pollError = error instanceof Error ? error.message : String(error);
    pollTrace.push(`+${Date.now() - startedAt}ms:ERROR(${pollError})`);
  }
  signal.throwIfAborted();
  if (!portOwnedByUs) {
    const exitInfo = await fetchProcessExitInfo(result.pid);
    log(`app_start-failure ${app.appId} port=${port} pid=${result.pid} polls=[${pollTrace.join(' ')}]`);
    const reason = pollError ? `端口探测失败（${pollError}）`
      : portTaken ? '端口监听者不是本次启动的进程（可能被外部进程抢占）'
      : `进程未能监听端口${formatExitStatus(exitInfo)}`;
    throw new Error(
      `应用 '${app.appId}' 后端启动失败：${reason}。请根据进程输出定位问题（常见：args 脚本路径错误、依赖缺失、语法错误、端口占用），修复后用 app_start 重新启动。${formatExitDetail(exitInfo)}`,
    );
  }

  // network: false 时，通配监听（node listen(port) 的 `*`）和非回环地址一样拒绝。
  // 声明了 network 的应用仍只警告 `*`，具体的非回环地址继续拒绝。
  const bindHosts = await invoke<string[]>('check_port_bind_address', { port });
  signal.throwIfAborted();
  const wildcardHosts = bindHosts.filter((host) => isWildcardBindHost(host));
  const nonLoopbackHosts = bindHosts.filter((host) => !isLoopbackBindHost(host) && !isWildcardBindHost(host));
  if (!appAccess.network && (wildcardHosts.length > 0 || nonLoopbackHosts.length > 0)) {
    const exposed = [...wildcardHosts, ...nonLoopbackHosts];
    const exitInfo = await fetchProcessExitInfo(result.pid);
    log(`app_start-failure ${app.appId} port=${port} pid=${result.pid} reason=offline-non-loopback hosts=[${exposed.join(',')}]`);
    const detail = formatExitDetail(exitInfo);
    throw new Error(
      `应用 '${app.appId}' 声明了 network: false，但后端监听在 ${exposed.join(', ')}。` +
      `通配地址会从局域网访问到。请把服务绑到 127.0.0.1 或 ::1。${detail}`,
    );
  }
  if (wildcardHosts.length > 0) {
    log(`app_start-warn ${app.appId} port=${port} pid=${result.pid} binds-wildcard（双栈通配，回环可达；如需局域网不可达请显式绑定 127.0.0.1/::1）`);
  }
  if (nonLoopbackHosts.length > 0) {
    const exitInfo = await fetchProcessExitInfo(result.pid);
    log(`app_start-failure ${app.appId} port=${port} pid=${result.pid} reason=non-loopback-bind hosts=[${nonLoopbackHosts.join(',')}]`);
    const detail = formatExitDetail(exitInfo);
    throw new Error(
      `应用 '${app.appId}' 后端监听在非回环地址（${nonLoopbackHosts.join(', ')}），` +
      `服务会暴露到局域网。请在 command/args 中配置服务只监听 localhost/127.0.0.1。${detail}`
    );
  }
  await queueAppOperation(app.appId, async () => {
    signal.throwIfAborted();
    await invoke('register_app_backend_port', { appId: app.appId, port });
    if (signal.aborted) {
      await invoke('unregister_app_backend_port', { appId: app.appId }).catch(() => undefined);
      signal.throwIfAborted();
    }
  });

  return { pid: result.pid, url, processScope };
}

/** 进程勘验信息：存活进程返回实时输出；已退出进程返回归档的退出码 + 回收前
 * 捕获的输出（cleanup 移除条目时归档）。取不到不致命，返回 null。 */
async function fetchProcessExitInfo(pid: number): Promise<BackgroundProcessExitInfo | null> {
  try {
    return await invoke<BackgroundProcessExitInfo | null>('background_process_exit_info', { pid });
  } catch {
    return null;
  }
}

/** 退出状态描述：exit=1 / signal=9；无信息时为空串。 */
function formatExitStatus(exitInfo: BackgroundProcessExitInfo | null): string {
  if (!exitInfo) return '';
  if (exitInfo.exitCode != null) return `（exit=${exitInfo.exitCode}）`;
  if (exitInfo.signal != null) return `（signal=${exitInfo.signal}）`;
  return '';
}

function formatExitDetail(exitInfo: BackgroundProcessExitInfo | null): string {
  const spawnLog = exitInfo?.logTail?.trim() ?? '';
  return spawnLog ? `\n进程输出：\n${spawnLog}` : '';
}

/** Node `listen(port)` 的双栈通配。`0.0.0.0` / `::` 走非回环分支，始终拒绝。 */
function isWildcardBindHost(host: string): boolean {
  return host === '*';
}

/** #60：监听地址回环判定（与 Rust app_runtime::is_loopback_bind 对齐）。 */
function isLoopbackBindHost(host: string): boolean {
  return host === 'localhost' || host === '::1' || host === '127.0.0.1' || host.startsWith('127.');
}

/** 启动后端用的生效访问：manifest 声明 ∩ 用户设置覆盖（覆盖只能收窄）。
 *  override 按当前工作区命名空间查找（C-2）。 */
async function resolveLaunchAccess(
  appId: string,
  manifestJson: string | null | undefined,
  workspacePath: string,
  signal: AbortSignal,
): Promise<PaprAccess> {
  const manifest = readAppManifest({ manifestJson: manifestJson ?? undefined });
  const settings = usePaprPermissionStore.getState().appSettings ?? await loadAppPermissions(signal);
  return resolveEffectiveAccess(manifest, settings, appId, normalizeWorkspaceId(workspacePath));
}

/** 设置变更后：对生效档（local/network）发生变化的运行中后端停掉再拉起，
 *  让 sandbox-exec 与新权限一致。local 收到 none 时只停不启（后端至少要 read）。 */
export async function syncRunningBackendsToAccess(
  prev: PaprAppSettings | null,
  next: PaprAppSettings,
  workspacePath: string,
): Promise<{ restarted: string[]; stoppedOnly: string[] }> {
  const restarted: string[] = [];
  const scope = appWorkspaceSignal();
  const stoppedOnly: string[] = [];

  const running = useAppRuntimeStore.getState().apps.filter(
    (app) => app.pid && app.command && app.port,
  );
  for (const app of running) {
    if (scope.aborted) break;
    if (!app.command || app.port == null || !app.pid) continue;
    const command = app.command;
    const port = app.port;
    const manifest = readAppManifest(app);
    const workspaceKey = normalizeWorkspaceId(workspacePath);
    const before = resolveEffectiveAccess(manifest, prev, app.appId, workspaceKey);
    const after = resolveEffectiveAccess(manifest, next, app.appId, workspaceKey);
    if (before.local === after.local && before.network === after.network) continue;

    try {
      const stopped = await queueAppOperation(app.appId, async () => {
        if (scope.aborted || !useAppRuntimeStore.getState().apps.includes(app)) return false;
        return stopAppBackendInQueue(app, 'app-permission-settings', {
          processScope: app.processScope ?? appProcessScope(workspacePath),
        });
      });
      if (!stopped || scope.aborted || !useAppRuntimeStore.getState().apps.includes(stopped)) continue;
    } catch (error) {
      if (!scope.aborted) toast.error(error instanceof Error ? error.message : String(error));
      continue;
    }

    if (after.local !== 'read' && after.local !== 'write') {
      stoppedOnly.push(app.appId);
      continue;
    }
    try {
      await launchAppBackend(
        {
          appId: app.appId,
          command,
          args: app.args ?? [],
          port,
          manifestJson: app.manifestJson,
        },
        workspacePath,
      );
      restarted.push(app.appId);
    } catch (error) {
      stoppedOnly.push(app.appId);
      if (!scope.aborted && !(error instanceof Error && error.name === 'AbortError')) {
        toast.error(error instanceof Error ? error.message : String(error));
      }
    }
  }
  return { restarted, stoppedOnly };
}
