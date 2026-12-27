import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useMcpConfirmStore, cancelPendingMcpConfirms } from './mcpConfirmStore';
import type { McpConfirmRequest } from '../tools/mcpTools';

function makeRequest(id: string): McpConfirmRequest {
  return {
    requestId: id,
    serverId: 'filesystem',
    serverName: 'Filesystem MCP',
    toolName: 'write_file',
    arguments: { path: '/tmp/x.txt', content: 'hello' },
  };
}

describe('useMcpConfirmStore', () => {
  beforeEach(() => {
    cancelPendingMcpConfirms();
  });

  it('approves a pending request and resolves the promise with true', async () => {
    const promise = useMcpConfirmStore.getState().requestConfirm(makeRequest('r1'));
    expect(useMcpConfirmStore.getState().pendingConfirm?.requestId).toBe('r1');

    useMcpConfirmStore.getState().respondToConfirm(true);

    await expect(promise).resolves.toBe(true);
    expect(useMcpConfirmStore.getState().pendingConfirm).toBeNull();
  });

  it('denies a pending request and resolves the promise with false', async () => {
    const promise = useMcpConfirmStore.getState().requestConfirm(makeRequest('r1'));

    useMcpConfirmStore.getState().respondToConfirm(false);

    await expect(promise).resolves.toBe(false);
    expect(useMcpConfirmStore.getState().pendingConfirm).toBeNull();
  });

  it('queues multiple requests and surfaces them one at a time', async () => {
    const first = useMcpConfirmStore.getState().requestConfirm(makeRequest('r1'));
    const second = useMcpConfirmStore.getState().requestConfirm(makeRequest('r2'));
    expect(useMcpConfirmStore.getState().pendingConfirm?.requestId).toBe('r1');

    useMcpConfirmStore.getState().respondToConfirm(true);
    expect(useMcpConfirmStore.getState().pendingConfirm?.requestId).toBe('r2');
    await expect(first).resolves.toBe(true);

    useMcpConfirmStore.getState().respondToConfirm(false);
    expect(useMcpConfirmStore.getState().pendingConfirm).toBeNull();
    await expect(second).resolves.toBe(false);
  });

  it('ignores a second response to the same request', async () => {
    const promise = useMcpConfirmStore.getState().requestConfirm(makeRequest('r1'));

    useMcpConfirmStore.getState().respondToConfirm(true);
    useMcpConfirmStore.getState().respondToConfirm(false);

    await expect(promise).resolves.toBe(true);
    expect(useMcpConfirmStore.getState().pendingConfirm).toBeNull();
  });

  it('ignores responses when no request is pending', () => {
    expect(() => useMcpConfirmStore.getState().respondToConfirm(true)).not.toThrow();
    expect(useMcpConfirmStore.getState().pendingConfirm).toBeNull();
  });

  it('expires each request with the backend timeout, ignoring clicks from a previous dialog', async () => {
    vi.useFakeTimers();
    try {
      const { requestConfirm, respondToConfirm } = useMcpConfirmStore.getState();
      const first = requestConfirm(makeRequest('r1'));
      await vi.advanceTimersByTimeAsync(1000);
      const second = requestConfirm(makeRequest('r2'));
      await vi.advanceTimersByTimeAsync(119_000);
      expect(useMcpConfirmStore.getState().pendingConfirm?.requestId).toBe('r2');
      respondToConfirm(true, 'r1');
      expect(useMcpConfirmStore.getState().pendingConfirm?.requestId).toBe('r2');
      respondToConfirm(true, 'r2');
      await expect(first).resolves.toBe(false);
      await expect(second).resolves.toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      cancelPendingMcpConfirms();
      vi.useRealTimers();
    }
  });

  it('cancelPendingMcpConfirms rejects the queue and clears the dialog', async () => {
    const first = useMcpConfirmStore.getState().requestConfirm(makeRequest('r1'));
    const second = useMcpConfirmStore.getState().requestConfirm(makeRequest('r2'));
    expect(useMcpConfirmStore.getState().pendingConfirm?.requestId).toBe('r1');

    cancelPendingMcpConfirms();

    await expect(first).resolves.toBe(false);
    await expect(second).resolves.toBe(false);
    expect(useMcpConfirmStore.getState().pendingConfirm).toBeNull();
  });
});
