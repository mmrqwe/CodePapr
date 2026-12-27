/** 后台进程登记的 previewUrl（camelCase）以及容错读取的 snake_case。 */
export interface PreviewUrlFields {
  previewUrl?: string | null;
  preview_url?: string | null;
  /** 新版宿主显式用 null 表示普通命令。旧版没有该字段。 */
  appDir?: string | null;
}

export interface PreviewProcess extends PreviewUrlFields { pid: number; startedAt?: number }

interface AppBackend {
  pid?: number;
  appDir?: string;
  port?: number;
}

export function findPreviewOwner<T extends AppBackend>(
  apps: readonly T[],
  process: PreviewUrlFields & { pid: number | null },
): T | undefined {
  if (process.pid === null || process.appDir === null) return;
  if (process.appDir) {
    return apps.find((app) => app.appDir ? app.appDir === process.appDir : app.pid === process.pid);
  }
  return apps.find((app) => app.pid === process.pid)
    ?? apps.find((app) => previewUrlMatchesPort(processPreviewUrl(process), app.port));
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/** 兼容 Rust camelCase 与旧前端误读的 snake_case。 */
export function processPreviewUrl(proc: PreviewUrlFields): string | undefined {
  return proc.previewUrl ?? proc.preview_url ?? undefined;
}

/**
 * 判断 preview URL 是否指向本机 loopback 上的给定端口。
 * 忽略 path/query；localhost / 127.0.0.1 / ::1 视为同一主机。
 */
export function previewUrlMatchesPort(
  url: string | null | undefined,
  port: number | null | undefined,
): boolean {
  return port != null && port > 0 && loopbackPort(url) === port;
}

export function loopbackPort(url: string | null | undefined): number | undefined {
  if (!url) return;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return;
    }
    let host = parsed.hostname.toLowerCase();
    if (host.startsWith('[') && host.endsWith(']')) {
      host = host.slice(1, -1);
    }
    if (!LOOPBACK_HOSTS.has(host)) {
      return;
    }
    const fallback = parsed.protocol === 'https:' ? 443 : 80;
    return parsed.port ? Number(parsed.port) : fallback;
  } catch {
    return;
  }
}

export function findPreviewProcessForPort<T extends PreviewUrlFields>(
  processes: T[],
  port: number | null | undefined,
  appDir?: string | null,
): T | undefined {
  if (!port || !Array.isArray(processes)) return undefined;
  // 启动时可能分配备用端口。新宿主以规范目录为准，绝不能仅凭端口认领普通进程。
  if (processes.some((proc) => proc.appDir !== undefined)) {
    if (!appDir) return;
    const owned = processes.filter((proc) => proc.appDir === appDir && loopbackPort(processPreviewUrl(proc)));
    return owned.length === 1 ? owned[0] : owned.find((proc) => previewUrlMatchesPort(processPreviewUrl(proc), port));
  }
  return processes.find((proc) => previewUrlMatchesPort(processPreviewUrl(proc), port));
}
