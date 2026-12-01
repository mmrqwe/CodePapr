import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { AgentWorkerToMainMessage, MainToAgentWorkerMessage } from './agentWorkerProtocol';
import type { AgentRuntimeTransport } from './agentRuntimeHost';
import { attachSidecarHostBridge } from './sidecarHostBridge';

const FRAME_EVENT = 'agent-runtime://frame';
const EXIT_EVENT = 'agent-runtime://exit';

// A detached agent and its replacement can share the same Node process.
const runtimeSends = new Map<string, Promise<void>>();

interface AgentRuntimeFrameEvent {
  runtimeId: string;
  message: AgentWorkerToMainMessage;
}

interface AgentRuntimeExitEvent {
  runtimeId: string;
  code: number | null;
  signal?: string | null;
  error?: string;
}

export interface SidecarTransportOptions {
  onWorkspaceMutated?: (paths: string[]) => void;
}

/**
 * App-level Node sidecar. Session switch detaches without killing the process;
 * crash recovery passes `{ kill: true }` so Rust starts a fresh Node.
 * Posts are queued until `agent_runtime_start` returns.
 */
export class SidecarTransport implements AgentRuntimeTransport {
  readonly kind = 'sidecar' as const;
  private runtimeId: string | null = null;
  private readonly queue: string[] = [];
  private ready = false;
  private terminated = false;
  private failed = false;
  private killRequested = false;
  private readonly messageListeners: Array<(message: AgentWorkerToMainMessage) => void> = [];
  private readonly errorListeners: Array<(error: { message: string; detail?: string }) => void> = [];
  private unlistenFrame: UnlistenFn | null = null;
  private unlistenExit: UnlistenFn | null = null;
  private detachHostBridge: (() => void) | null = null;
  private readonly onWorkspaceMutated?: (paths: string[]) => void;

  constructor(options: SidecarTransportOptions = {}) {
    this.onWorkspaceMutated = options.onWorkspaceMutated;
    void this.start();
  }

  private async start(): Promise<void> {
    try {
      const runtimeId = await invoke<string>('agent_runtime_start');
      if (this.terminated) {
        return;
      }
      this.runtimeId = runtimeId;
      const detachHostBridge = await attachSidecarHostBridge({
        runtimeId,
        onWorkspaceMutated: this.onWorkspaceMutated,
      });
      if (this.terminated) {
        detachHostBridge();
        return;
      }
      this.detachHostBridge = detachHostBridge;
      const unlistenFrame = await listen<AgentRuntimeFrameEvent>(FRAME_EVENT, (event) => {
        if (event.payload.runtimeId !== this.runtimeId) return;
        for (const listener of this.messageListeners) {
          listener(event.payload.message);
        }
      });
      if (this.terminated) {
        unlistenFrame();
        return;
      }
      this.unlistenFrame = unlistenFrame;
      const unlistenExit = await listen<AgentRuntimeExitEvent>(EXIT_EVENT, (event) => {
        if (event.payload.runtimeId !== this.runtimeId) return;
        if (this.terminated) return;
        const detail = event.payload.error
          ?? (event.payload.signal ? `signal ${event.payload.signal}` : `exit ${event.payload.code ?? 'unknown'}`);
        this.fail({ message: `Agent sidecar exited (${detail})`, detail });
      });
      if (this.terminated || this.failed) {
        unlistenExit();
        return;
      }
      this.unlistenExit = unlistenExit;

      this.ready = true;
      for (const line of this.queue.splice(0)) this.send(runtimeId, line);
    } catch (error) {
      this.fail({
        message: `Failed to start agent sidecar: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  private fail(error: { message: string; detail?: string }): void {
    if (this.terminated || this.failed) return;
    this.failed = true;
    this.queue.length = 0;
    this.detachListeners();
    for (const listener of this.errorListeners) {
      listener(error);
    }
  }

  post(message: MainToAgentWorkerMessage, _transfer?: Transferable[]): void {
    if (this.terminated || this.failed) return;
    const line = `${JSON.stringify(message)}\n`;
    if (!this.ready || !this.runtimeId) {
      this.queue.push(line);
      return;
    }
    this.send(this.runtimeId, line);
  }

  private send(runtimeId: string, line: string): void {
    const previous = runtimeSends.get(runtimeId) ?? Promise.resolve();
    const send = async () => {
      if (this.killRequested || this.failed) return;
      try {
        await invoke('agent_runtime_send', { runtimeId, line });
      } catch (error) {
        this.fail({
          message: `Failed to send to agent sidecar: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    };
    const pending = previous.then(send, send);
    runtimeSends.set(runtimeId, pending);
    const clear = () => {
      if (runtimeSends.get(runtimeId) === pending) runtimeSends.delete(runtimeId);
    };
    void pending.then(clear, clear);
  }

  addMessageListener(listener: (message: AgentWorkerToMainMessage) => void): void {
    this.messageListeners.push(listener);
  }

  addErrorListener(listener: (error: { message: string; detail?: string }) => void): void {
    this.errorListeners.push(listener);
  }

  terminate(options?: { kill?: boolean }): void {
    if (this.terminated) return;
    this.terminated = true;
    this.killRequested = options?.kill === true;
    this.queue.length = 0;
    const runtimeId = this.runtimeId;
    this.runtimeId = null;
    this.detachListeners();
    if (this.killRequested && runtimeId) {
      void invoke('agent_runtime_stop', { runtimeId }).catch(() => undefined);
    }
  }

  private detachListeners(): void {
    this.unlistenFrame?.();
    this.unlistenExit?.();
    this.unlistenFrame = null;
    this.unlistenExit = null;
    this.detachHostBridge?.();
    this.detachHostBridge = null;
  }
}
