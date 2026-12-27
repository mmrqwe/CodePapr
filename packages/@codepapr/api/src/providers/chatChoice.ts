import type { IChatResponse } from '@codepapr/types';
import { stripReasoningPlaceholderEchoes } from './reasoningRoundTrip';
import { getRequestOutputTokenLimit, reachedRequestOutputLimit } from './requestBodyOverrides';
import { finalizeStreamingToolCalls, type StreamingToolCallState } from './streaming';
import { checkCompletion, mergeFinishReason, readChatText, type ChatText } from './completionStatus';

export interface ChatChoice {
  message: ChatText & {
    role: 'assistant';
    reasoning_content?: string;
    reasoning?: string;
    tool_calls?: Array<{
      id: string;
      type: 'function';
      function: { name: string; arguments: string };
    }>;
  };
  finish_reason?: string | null;
}

interface ChoiceParts {
  provider: string;
  stream?: boolean;
  content: string;
  reasoningContent?: string;
  toolCallStates: StreamingToolCallState[];
  finishReason?: string | null;
}

// 网关可能只发 [DONE] 或在非流式响应里省略 finish_reason。两条路径都按
// 实际发送的输出上限判断是否截断，在参数修复前丢弃未完成的工具调用。
export function finalizeChatChoice(
  parts: ChoiceParts,
  body: Record<string, unknown>,
  outputTokens: number,
): IChatResponse['choices'][number] {
  const finishReason = parts.finishReason ||
    (reachedRequestOutputLimit(body, outputTokens) ? 'length' : 'unknown');
  const truncated = finishReason === 'length';
  checkCompletion(parts.provider, finishReason, parts.content, parts.toolCallStates.length > 0);
  return {
    message: {
      role: 'assistant',
      content: parts.content,
      reasoningContent: stripReasoningPlaceholderEchoes(parts.reasoningContent),
      toolCalls: truncated ? undefined : finalizeStreamingToolCalls(parts.toolCallStates, parts.stream ? parts.provider : undefined),
    },
    finishReason,
    ...(truncated && {
      outputTruncation: {
        reason: parts.finishReason || 'output_token_limit',
        maxOutputTokens: getRequestOutputTokenLimit(body),
      },
    }),
  };
}

export function normalizeChatChoices(
  choices: ChatChoice[],
  body: Record<string, unknown>,
  outputTokens: number,
  provider: string,
): IChatResponse['choices'] {
  return choices.map(({ message, finish_reason }) => {
    const { text, refused } = readChatText(message);
    return finalizeChatChoice({
      provider, content: text,
      reasoningContent: message.reasoning_content ?? message.reasoning,
      toolCallStates: (message.tool_calls ?? []).map(call => ({
        id: call.id, name: call.function.name, argumentsText: call.function.arguments,
      })),
      finishReason: mergeFinishReason(refused ? 'refusal' : undefined, finish_reason),
    }, body, outputTokens);
  });
}
