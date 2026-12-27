import { AppendOnlyLog } from '@codepapr/core';
import type { IMessage } from '@codepapr/types';
import type { AgentRuntimeHost } from './agentRuntimeHost';
import type { AgentWorkerChatPayload, MainToAgentWorkerMessage } from './agentWorkerProtocol';

interface Entry {
  log: AppendOnlyLog;
  writing: boolean;
}

interface SyncWaiter {
  sessionId: string;
  resolve: (messages: IMessage[]) => void;
  reject: (error: Error) => void;
}

export interface ChatLogReservation {
  log: AppendOnlyLog;
  additions?: IMessage[];
  invalidate(): void;
  release(unfinished?: Promise<unknown>): void;
}

// Keep the cache bounded without retaining a chat payload, credentials or callbacks.
const MAX_SESSION_LOGS = 8;

function createLog(sessionId: string, messages: IMessage[]): AppendOnlyLog {
  const log = new AppendOnlyLog(sessionId);
  // replaceMessages validates rows and computes bytes in one pass.
  if (messages.length) log.replaceMessages(messages);
  return log;
}

/** Each runtime owns its own cache. Only an idle entry is safe to mutate in place. */
export class RuntimeChatHistory {
  private readonly entries = new Map<string, Entry>();
  private readonly waiting = new Map<string, SyncWaiter>();

  constructor(private readonly post: AgentRuntimeHost['postMessage']) {}

  reserve({ sessionId, messages, incrementalSync }: Pick<AgentWorkerChatPayload,
    'sessionId' | 'messages' | 'incrementalSync'>): ChatLogReservation | undefined {
    if (!incrementalSync) return this.claim(sessionId, createLog(sessionId, messages));

    const { expectedBaseLength, prefixHash, newMessages } = incrementalSync;
    const cached = this.entries.get(sessionId);
    if (!cached || cached.log.length() < expectedBaseLength
      || cached.log.computeHashUpTo(expectedBaseLength) !== prefixHash) return;

    let { log } = cached;
    if (cached.writing) {
      // The previous agent may still append tools after its cancellation ACK.
      log = createLog(sessionId, log.getAllMessages().slice(0, expectedBaseLength));
    } else if (log.length() > expectedBaseLength) {
      log.truncateTo(expectedBaseLength);
    }
    return this.claim(sessionId, log, newMessages);
  }

  private claim(sessionId: string, log: AppendOnlyLog, additions?: IMessage[]): ChatLogReservation {
    const entry = { log, writing: true };
    this.entries.set(sessionId, entry);
    if (this.entries.size > MAX_SESSION_LOGS) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    return {
      log,
      additions,
      invalidate: () => {
        if (this.entries.get(sessionId) === entry) this.entries.delete(sessionId);
      },
      release: unfinished => {
        log.stopAppendCapture();
        const done = () => { entry.writing = false; };
        if (unfinished) void unfinished.then(done, done);
        else done();
      },
    };
  }

  /** A full reply already includes the incoming delta. Never append it twice. */
  async resync({ requestId, sessionId }: Pick<AgentWorkerChatPayload, 'requestId' | 'sessionId'>,
    signal: AbortSignal, timeoutMs: number): Promise<ChatLogReservation> {
    signal.throwIfAborted();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let waiter: SyncWaiter | undefined;
    const onAbort = () => waiter?.reject(new DOMException('Session was cancelled', 'AbortError'));
    try {
      const messages = await new Promise<IMessage[]>((resolve, reject) => {
        waiter = { sessionId, resolve, reject };
        this.waiting.set(requestId, waiter);
        signal.addEventListener('abort', onAbort, { once: true });
        // The chat watchdog starts only after sync completes.
        timer = setTimeout(() => reject(new Error('Session history sync timed out')), timeoutMs);
        this.post({ type: 'sync-mismatch', requestId, sessionId });
      });
      signal.throwIfAborted();
      return this.claim(sessionId, createLog(sessionId, messages));
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (this.waiting.get(requestId) === waiter) this.waiting.delete(requestId);
    }
  }

  accept({ requestId, sessionId, messages }: Extract<MainToAgentWorkerMessage, { type: 'full-sync-response' }>) {
    const waiter = this.waiting.get(requestId);
    if (waiter?.sessionId !== sessionId) return;
    this.waiting.delete(requestId);
    waiter.resolve(messages);
  }
}
