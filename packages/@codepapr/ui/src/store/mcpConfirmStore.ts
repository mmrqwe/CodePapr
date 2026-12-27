import { create } from 'zustand';
import type { McpConfirmRequest } from '../tools/mcpTools';
import { MCP_CONFIRM_TIMEOUT_MS } from '../utils/mcpTypes';

interface PendingMcpConfirm {
  request: McpConfirmRequest;
  resolve: (approved: boolean) => void;
}

interface McpConfirmStoreState {
  pendingConfirm: McpConfirmRequest | null;
  requestConfirm: (request: McpConfirmRequest, signal?: AbortSignal) => Promise<boolean>;
  respondToConfirm: (approved: boolean, requestId?: string) => void;
  cancelPendingConfirms: () => void;
}

const pendingQueue: PendingMcpConfirm[] = [];

function syncPending(set: (state: Partial<McpConfirmStoreState>) => void): void {
  set({ pendingConfirm: pendingQueue[0]?.request ?? null });
}

export const useMcpConfirmStore = create<McpConfirmStoreState>((set) => ({
  pendingConfirm: null,

  requestConfirm: (request, signal) => {
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const wasEmpty = pendingQueue.length === 0;
      const cancel = () => {
        const index = pendingQueue.indexOf(entry);
        if (index < 0) return;
        pendingQueue.splice(index, 1);
        if (index === 0) syncPending(set);
        entry.resolve(false);
      };
      const timeout = setTimeout(cancel, MCP_CONFIRM_TIMEOUT_MS);
      const entry: PendingMcpConfirm = {
        request,
        resolve: approved => {
          clearTimeout(timeout);
          signal?.removeEventListener('abort', cancel);
          resolve(approved);
        },
      };
      signal?.addEventListener('abort', cancel, { once: true });
      pendingQueue.push(entry);
      if (wasEmpty) {
        syncPending(set);
      }
    });
  },

  respondToConfirm: (approved, requestId) => {
    const entry = pendingQueue[0];
    if (!entry || (requestId !== undefined && entry.request.requestId !== requestId)) return;
    pendingQueue.shift();
    syncPending(set);
    entry.resolve(approved);
  },

  cancelPendingConfirms: () => {
    cancelPendingMcpConfirms();
  },
}));

/** 切工作区/销毁回合：拒绝全部排队中的 MCP 确认，避免弹窗留在新项目上。 */
export function cancelPendingMcpConfirms(): void {
  const removed = pendingQueue.splice(0);
  useMcpConfirmStore.setState({ pendingConfirm: null });
  for (const entry of removed) {
    entry.resolve(false);
  }
}
