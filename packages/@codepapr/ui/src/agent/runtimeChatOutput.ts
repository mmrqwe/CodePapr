import type { AppendOnlyLog } from '@codepapr/core';
import type { IAgentResponse, IChatStreamEvent } from '@codepapr/types';
import { withSubagentUsage, type UsageByTier } from '../utils/agentUsage';
import type { AgentWorkerToMainMessage, MidLoopCompactionCommit } from './agentWorkerProtocol';

type ChatResult = Extract<AgentWorkerToMainMessage, { type: 'result' }>;

/** Turn-local output. Captured rows survive compaction, unlike the active model log. */
export class RuntimeChatOutput {
  private readonly startIndex: number;
  private readonly capture?: ReturnType<AppendOnlyLog['startAppendCapture']>;
  private readonly checkpoints: MidLoopCompactionCommit['checkpointMessage'][] = [];
  private compacted = false;

  constructor(
    private readonly log: AppendOnlyLog,
    captureTranscript: boolean | undefined,
    private readonly usage: UsageByTier,
  ) {
    this.startIndex = log.length();
    if (captureTranscript) this.capture = log.startAppendCapture();
  }

  event(event: IChatStreamEvent) {
    if (event.type === 'context-compacted') this.compacted = true;
    // Snapshot only confirmed child and summary usage in case this turn later fails.
    return withSubagentUsage(event, this.usage);
  }

  committed({ checkpointMessage, retainedMessageIds }: MidLoopCompactionCommit): void {
    if (!this.capture || !checkpointMessage.contextCheckpoint) return;
    const retainedTailStartMessageId = retainedMessageIds[0];
    this.checkpoints.push({
      ...checkpointMessage,
      contextCheckpoint: {
        ...checkpointMessage.contextCheckpoint,
        ...(retainedTailStartMessageId ? { retainedTailStartMessageId } : {}),
      },
    });
  }

  result(requestId: string, response: IAgentResponse): ChatResult {
    return {
      type: 'result',
      requestId,
      // Snapshot the same per-tier totals as stream events. The parent bill stays separate.
      response: Object.keys(this.usage).length
        ? { ...response, subagentCacheStatsByTier: { ...this.usage } }
        : response,
      deltaMessages: this.log.getMessagesSince(this.startIndex),
      logLength: this.log.length(),
      // A replacement changes the meaning of startIndex. The host must replace
      // its entire active log, even for a prune without a compaction event.
      ...(this.compacted || this.capture?.replaced
        ? { compacted: true, fullMessages: this.log.getAllMessages().slice() }
        : {}),
      ...(this.capture ? { archiveMessages: [...this.capture.messages, ...this.checkpoints] } : {}),
    };
  }
}
