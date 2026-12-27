import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { AgentWorkerToMainMessage, MainToAgentWorkerMessage } from './agentWorkerProtocol';
import type { AgentRuntimeTransport } from './agentRuntimeHost';
import { attachSidecarHostBridge } from './sidecarHostBridge';
import { acquireRuntime, bounded, releaseRuntime, runtimeInUse } from './sidecarLifecycle';

const FRAME_EVENT = 'agent-runtime://frame';
const EXIT_EVENT = 'agent-runtime://exit';
type Outgoing = { type: MainToAgentWorkerMessage['type']; line: string };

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
 * crash recovery can stop the process once all owners have detached.
 * Posts are queued until `agent_runtime_start` returns.
 */
export class SidecarTransport implements AgentRuntimeTransport {
  readonly kind = 'sidecar' as const;
  private runtimeId: string | null = null;
  private readonly queue: Outgoing[] = [];
  private ready = false;
  private terminated = false;
  private failed = false;
  private killRequested = false;
  private readonly lifetime = new AbortController();
  private frameCount = 0;
  private unansweredPings = 0;
  private readonly messageListeners: Array<(message: AgentWorkerToMainMessage) => void> = [];
  private readonly errorListeners: Array<(error: { message: string; detail?: string }) => void> = [];
  private unlistenFrame: UnlistenFn | null = null;
  private unlistenExit: UnlistenFn | null = null;
  private detachHostBridge: (() => void) | null = null;
  private readonly onWorkspaceMutated?: (paths: string[]) => void;
  private ownsRequest?: (requestId: string) => boolean;

  constructor(options: SidecarTransportOptions = {}) {
    this.onWorkspaceMutated = options.onWorkspaceMutated;
    void this.start();
  }

  private readonly onUnresponsive = () => {
    this.fail({ message: 'Agent sidecar unresponsive (shared heartbeat lost)' }, true);
  };

  private async start(): Promise<void> {
    try {
      const runtimeId = await acquireRuntime(this.onUnresponsive, this.lifetime.signal);
      if (!runtimeId) return;
      if (this.terminated) {
        releaseRuntime(runtimeId, this.onUnresponsive, this.killRequested, false);
        return;
      }
      this.runtimeId = runtimeId;
      await bounded(this.attach(runtimeId), 15_000, 'Sidecar registration', this.lifetime.signal);
    } catch (error) {
      this.fail({
        message: `Failed to start agent sidecar: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  private async attach(runtimeId: string): Promise<void> {
    const detachHostBridge = await attachSidecarHostBridge({
      runtimeId,
      onWorkspaceMutated: this.onWorkspaceMutated,
      ownsRequest: id => this.ownsRequest?.(id) ?? false,
      signal: this.lifetime.signal,
    });
    if (this.terminated) {
      detachHostBridge();
      return;
    }
    this.detachHostBridge = detachHostBridge;
    const unlistenFrame = await listen<AgentRuntimeFrameEvent>(FRAME_EVENT, (event) => {
      if (event.payload.runtimeId !== this.runtimeId) return;
      // Activity from any owner proves that the shared process is alive.
      this.frameCount++;
      this.unansweredPings = 0;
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
      this.fail({ message: `Agent sidecar exited (${detail})`, detail }, true);
    });
    if (this.terminated || this.failed) {
      unlistenExit();
      return;
    }
    this.unlistenExit = unlistenExit;

    this.ready = true;
    for (const frame of this.queue.splice(0)) this.send(runtimeId, frame);
  }

  private fail(error: { message: string; detail?: string }, exited = false): void {
    if (this.terminated || this.failed) return;
    this.failed = true;
    this.terminate({ kill: !exited });
    for (const listener of this.errorListeners) {
      listener(error);
    }
  }

  post(message: MainToAgentWorkerMessage, _transfer?: Transferable[]): void {
    if (this.terminated || this.failed) return;
    const frame = { type: message.type, line: `${JSON.stringify(message)}\n` };
    if (!this.ready || !this.runtimeId) {
      this.queue.push(frame);
      return;
    }
    this.send(this.runtimeId, frame);
  }

  private send(runtimeId: string, { type, line }: Outgoing): void {
    const previous = runtimeSends.get(runtimeId) ?? Promise.resolve();
    const send = async () => {
      if (this.killRequested || this.failed) {
        // A slow earlier write may outlive the cancellation ACK timeout.
        // Still stop this owner's work when another owner kept Node alive.
        if ((type !== 'cancel-session' && type !== 'cancel-app-agent') || !runtimeInUse(runtimeId)) return;
      }
      try {
        const frameCount = this.frameCount;
        // The server itself allows 30s to drain the pipe. Bound a lost RPC
        // as well, so it cannot pin the queue of a replacement forever.
        await bounded(invoke('agent_runtime_send', { runtimeId, line }), 35_000, 'Sidecar send');
        if (type === 'ping' && this.frameCount === frameCount) this.unansweredPings++;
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

  setRequestOwner(ownsRequest: (requestId: string) => boolean): void {
    this.ownsRequest = ownsRequest;
  }

  addMessageListener(listener: (message: AgentWorkerToMainMessage) => void): void {
    this.messageListeners.push(listener);
  }

  addErrorListener(listener: (error: { message: string; detail?: string }) => void): void {
    this.errorListeners.push(listener);
  }

  terminate(options?: { kill?: boolean; unresponsive?: boolean }): void {
    if (this.terminated) return;
    this.terminated = true;
    this.ownsRequest = undefined;
    this.killRequested = options?.kill === true;
    this.queue.length = 0;
    const runtimeId = this.runtimeId;
    this.runtimeId = null;
    this.lifetime.abort(this.killRequested ? 'kill' : 'detach');
    this.detachListeners();
    if (runtimeId) {
      // A ping queued behind a slow write does not prove the whole Node
      // process is dead. Require multiple acknowledged writes without a frame.
      const lost = this.killRequested && options?.unresponsive === true && this.unansweredPings >= 2;
      releaseRuntime(runtimeId, this.onUnresponsive, this.killRequested, lost);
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
