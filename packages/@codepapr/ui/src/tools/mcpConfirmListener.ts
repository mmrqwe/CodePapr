import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { MCP_CONFIRM_TIMEOUT_MS } from '../utils/mcpTypes';

export interface McpConfirmRequest {
  requestId: string;
  serverId: string;
  serverName: string;
  toolName: string;
  arguments: Record<string, unknown>;
}

export type McpConfirmHandler = (request: McpConfirmRequest, signal: AbortSignal) => Promise<boolean>;

let confirmHandler: McpConfirmHandler | null = null;
let stop: UnlistenFn | null = null;
let registration: Promise<void> | null = null;
let requested = false;
const pending = new Map<string, AbortController>();

export function setMcpConfirmHandler(handler: McpConfirmHandler | null): void {
  confirmHandler = handler;
}

async function handleRequest(request: McpConfirmRequest): Promise<void> {
  const { requestId } = request;
  if (!requestId || pending.has(requestId)) return;
  const controller = new AbortController();
  const deadline = Date.now() + MCP_CONFIRM_TIMEOUT_MS;
  pending.set(requestId, controller);
  let approved = false;
  try {
    approved = await confirmHandler?.(request, controller.signal) ?? false;
  } catch {
    // 确认界面异常时拒绝调用。
  }
  if (controller.signal.aborted) return;
  pending.delete(requestId);
  if (Date.now() >= deadline) return;
  try {
    await invoke('mcp_confirm_response', { requestId, approved });
  } catch {
    // 取消事件和回复可能交错到达，宿主已移除过期请求。
  }
}

async function register() {
  let current = true;
  // 先监听取消，避免收到请求后、注册取消回调前错过撤回。
  const offCancel = await listen<{ requestId: string }>('mcp-confirm-cancel', ({ payload }) => {
    if (!current || !requested) return;
    pending.get(payload.requestId)?.abort();
    pending.delete(payload.requestId);
  });
  try {
    const offRequest = await listen<McpConfirmRequest>('mcp-confirm-request', ({ payload }) => {
      if (current && requested) return handleRequest(payload);
    });
    const dispose = () => {
      current = false;
      offRequest();
      offCancel();
    };
    if (requested) stop = dispose;
    else dispose();
  } catch (error) {
    current = false;
    offCancel();
    throw error;
  }
}

export async function initMcpConfirmListener(): Promise<void> {
  requested = true;
  if (stop) return;
  // React Strict Mode 重挂载时共享同一对在途注册。
  registration ??= register().catch(() => {
    console.warn('[CodePapr] MCP 确认监听注册失败');
  }).finally(() => { registration = null; });
  await registration;
}

export function disposeMcpConfirmListener(): void {
  requested = false;
  stop?.();
  stop = null;
  for (const controller of pending.values()) controller.abort();
  pending.clear();
}
