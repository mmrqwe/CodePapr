import type { IAgentResponse, IMessage } from '@codepapr/types';
import type { CompactionSettings } from '../store/internals/types';
import {
  buildTurnMaterial,
  detectTurnMemorySignals,
  shouldRunDeliveryCurator,
  type GateMessage,
  type TurnMemorySignals,
} from '../utils/memoryGate';
import { getMemoryMdPressure, toMemoryMdLang } from '../utils/memoryFile';
import { runMemoryCurator } from '../utils/memoryCuratorRunner';
import type {
  AgentWorkerToMainMessage,
  HarnessMemoryOperation,
  HarnessMemoryReply,
  MainToAgentWorkerMessage,
} from './agentWorkerProtocol';

const MEMORY_TIMEOUT_MS = 20_000;
type MemoryResponse = Extract<MainToAgentWorkerMessage, { type: 'harness/memory-response' }>;
type Outcome = Extract<AgentWorkerToMainMessage, { type: 'harness-memory-finished' }>['outcome'];
type PendingOperation = { requestId: string; resolve: (reply: HarnessMemoryReply) => void };

export function resolveHeadlessCuratorSettings(settings: CompactionSettings): CompactionSettings {
  const sameProvider = (settings.fastApiMode ?? settings.apiMode) === settings.apiMode
    && (settings.fastApiFormat ?? settings.apiFormat) === settings.apiFormat;
  const normalizeBase = (base: string | undefined) => base?.trim().replace(/\/+$/, '') ?? '';
  const fastBase = normalizeBase(settings.fastBaseURL);
  const sameEndpoint = sameProvider && (!fastBase || fastBase === normalizeBase(settings.baseURL));
  // The CLI key can be inherited only by a fast profile on the same endpoint.
  if (sameEndpoint || settings.fastApiKey?.trim()) return settings;
  return { ...settings, compactionModel: 'primary' };
}

export function getHeadlessTurnMemory(
  userInput: string,
  result: IAgentResponse,
  delta: readonly IMessage[],
): { material: string; signals: TurnMemorySignals } {
  const succeeded = new Set(delta.flatMap((message) => (
    message.toolResult?.success && !message.toolResult.error ? [message.toolResult.toolCallId] : []
  )));
  const messages: GateMessage[] = [
    { id: 'user', role: 'user', content: userInput },
    {
      id: 'assistant',
      role: 'assistant',
      content: result.content,
      toolInvocations: delta.flatMap((message) => message.toolCalls ?? [])
        .filter((tool) => tool.name === 'bash' && succeeded.has(tool.id))
        .map((tool) => ({ ...tool, status: 'success' })),
    },
  ];
  return { material: buildTurnMaterial(messages), signals: detectTurnMemorySignals(messages) };
}

export function createHeadlessMemoryMaintenance(
  emit: (message: AgentWorkerToMainMessage) => void,
) {
  let nextOperation = 0;
  const pending = new Map<string, PendingOperation>();
  const active = new Map<string, AbortController>();
  let consolidationWall: { workspacePath: string; content: string } | undefined;

  function request(
    requestId: string,
    operation: HarnessMemoryOperation,
    signal: AbortSignal,
  ): Promise<HarnessMemoryReply> {
    signal.throwIfAborted();
    const operationId = `${requestId}:memory-${++nextOperation}`;
    return new Promise((resolve) => {
      const cleanup = (reply: HarnessMemoryReply) => {
        pending.delete(operationId);
        signal.removeEventListener('abort', abort);
        resolve(reply);
      };
      const abort = () => cleanup({ ok: false, reason: 'unavailable' });
      pending.set(operationId, { requestId, resolve: cleanup });
      signal.addEventListener('abort', abort, { once: true });
      emit({ type: 'harness-memory-request', requestId, operationId, operation });
    });
  }

  return {
    respond(message: MemoryResponse): void {
      const waiter = pending.get(message.operationId);
      if (waiter?.requestId === message.requestId) waiter.resolve(message.reply);
    },

    cancel(requestId: string): void {
      active.get(requestId)?.abort();
    },

    async run(params: {
      requestId: string;
      workspacePath: string;
      settings: CompactionSettings;
      material: string;
      /** Delivery uses the same opt-in signal gate as desktop; pre-compaction omits it. */
      signals?: TurnMemorySignals;
      refresh: (content: string | null) => void;
    }): Promise<Outcome> {
      const { requestId, workspacePath, settings, material, signals, refresh } = params;
      const controller = new AbortController();
      active.set(requestId, controller);
      const signal = controller.signal;
      const writeDeadlineMs = Date.now() + MEMORY_TIMEOUT_MS;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<Outcome>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve('timeout');
        }, MEMORY_TIMEOUT_MS);
      });
      const maintain = async (): Promise<Outcome | 'conflict'> => {
        const read = await request(requestId, { kind: 'read' }, signal);
        signal.throwIfAborted();
        if (!read.ok || read.content === undefined) return 'failed';
        const current = read.content;
        refresh(current);
        const overPressure = getMemoryMdPressure(current).overPressure;
        if (signals) {
          if (!overPressure && !shouldRunDeliveryCurator(signals)) return 'skipped';
          if (overPressure && workspacePath === consolidationWall?.workspacePath &&
              current === consolidationWall.content &&
              !signals.cue && !signals.constraint && !signals.agentProposal) return 'skipped';
        }
        if (!material.trim() && !overPressure) return 'skipped';
        const outcome = await runMemoryCurator({
          workspacePath,
          currentMd: current,
          currentRevision: read.revision,
          material,
          settings: resolveHeadlessCuratorSettings(settings),
          lang: toMemoryMdLang(settings.lang),
          mode: overPressure ? 'consolidate' : 'update',
          abortSignal: signal,
          writeDeadlineMs,
          writeMemory: async (_workspace, content, options) => {
            const write = await request(requestId, {
              kind: 'write',
              content: content.endsWith('\n') ? content : `${content}\n`,
              expectedContent: options.expectedContent,
              ...(options.expectedRevision !== undefined
                ? { expectedRevision: options.expectedRevision }
                : {}),
              deadlineUnixMs: options.writeDeadlineMs,
            }, signal);
            signal.throwIfAborted();
            if (!write.ok) {
              if (write.reason === 'expired') controller.abort();
              signal.throwIfAborted();
              return write.reason === 'conflict'
                ? { ok: false, stale: true, reasons: ['concurrent-change'] }
                : { ok: false, reasons: ['write-failed'] };
            }
            refresh(content);
            return { ok: true, reasons: [] };
          },
        });
        if (outcome.kind === 'updated') {
          consolidationWall = undefined;
        } else if (outcome.kind === 'rejected' && outcome.reasons.includes('concurrent-change')) {
          return 'conflict';
        } else if (overPressure && current !== null && (
          outcome.kind === 'nochange' || (outcome.kind === 'rejected'
            && !outcome.reasons.some((reason) => reason.startsWith('write-failed')))
        )) {
          consolidationWall = { workspacePath, content: current };
        }
        return outcome.kind;
      };
      const retryOnConflict = async (): Promise<Outcome> => {
        const first = await maintain();
        if (first !== 'conflict') return first;
        // Rebuild the proposal from the newest file within this run's original deadline.
        const retry = await maintain();
        return retry === 'conflict' ? 'rejected' : retry;
      };
      try {
        return await Promise.race([
          retryOnConflict().catch((): Outcome => signal.aborted ? 'timeout' : 'failed'),
          timeout,
        ]);
      } finally {
        clearTimeout(timer);
        controller.abort();
        if (active.get(requestId) === controller) active.delete(requestId);
      }
    },
  };
}
