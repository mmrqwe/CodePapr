/**
 * ResponseProvider: OpenAI Responses API / Volcengine ARK Responses 兼容适配器
 *
 * 用于对接 POST /v1/responses（或 /responses）的 Responses API 规范服务。
 */

import {
  IChatRequest,
  IChatResponse,
  IChatStreamEvent,
} from '@codepapr/types';
import { Logger, sortedStringify } from '@codepapr/common';
import { BaseLLMProvider, isBillingErrorCode, ProviderConfig, ProviderRequestError, providerEndpoint } from './ILLMProvider';
import {
  applyStreamingToolCallDeltas,
  finalizeStreamingToolCalls,
  isRetriableStreamErrorType,
  readSseStream,
  parseSseChunk,
  rethrowStreamError,
  withStreamIdleRetry,
} from './streaming';
import { streamTextEvents } from './streamUnicode';
import { DEFAULT_MAX_TOKENS, sanitizeMaxTokens } from '../tokenLimits';
import { isOfficialApiHost, responseReasoning } from './officialApi';
import { getRequestOutputTokenLimit, reachedRequestOutputLimit } from './requestBodyOverrides';
import { shouldSendReasoningEffort, shouldSendThinkingType } from './thinkingPayload';
import {
  applyOpencodeGatewayHeaders,
  isOpencodeGatewayBase,
  resolveOpencodeSessionId,
} from './opencodeGateway';
import { mergeOpenAIUsage, normalizeOpenAICompatibleUsage, type OpenAICompatibleUsage } from './openAIUsage';
import { checkCompletion, mergeFinishReason, readChatText, type ChatText } from './completionStatus';
import type { ChatChoice } from './chatChoice';
import { orderedResponsesCalls, upsertResponsesToolCall, type ResponsesToolCallState } from './responseToolCalls';

const log = new Logger('ResponseProvider');

export { CODEPAPR_OPENCODE_USER_AGENT } from './opencodeGateway';

interface ResponseOutputMessagePart {
  type?: 'output_text' | 'text' | 'reasoning_text' | 'reasoning' | 'summary_text' | string;
  text?: string;
  refusal?: string;
}

interface ResponseReasoningSummaryPart {
  type?: string;
  text?: string;
}

interface ResponseOutputItem {
  id?: string;
  type?: 'message' | 'function_call' | 'reasoning' | 'reasoning_summary' | string;
  role?: 'assistant' | string;
  name?: string;
  call_id?: string;
  arguments?: string;
  content?: string | ResponseOutputMessagePart[];
  summary?: string | ResponseReasoningSummaryPart[];
  text?: string;
  status?: string;
}

interface ResponseError {
  code?: string | null;
  type?: string | null;
  message?: string;
}

interface ResponseObject {
  id?: string;
  object?: string;
  status?: string;
  model?: string;
  output?: ResponseOutputItem[];
  choices?: ChatChoice[];
  usage?: OpenAICompatibleUsage;
  system_fingerprint?: string;
  error?: ResponseError | null;
  incomplete_details?: { reason?: string } | null;
}

interface ResponseStreamChunk extends ResponseError {
  id?: string;
  delta?: string | { text?: string; content?: string };
  text?: string;
  refusal?: string;
  call_id?: string;
  item_id?: string;
  output_index?: number;
  name?: string;
  arguments?: string;
  item?: ResponseOutputItem;
  part?: ResponseOutputMessagePart;
  response?: ResponseObject;
  choices?: Array<{
    index?: number;
    message?: ChatChoice['message'];
    delta?: ChatText & {
      reasoning_content?: string;
      reasoning?: string;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: 'function';
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: OpenAICompatibleUsage;
  error?: ResponseError | null;
}

const RETRIABLE_RESPONSES_ERROR_CODES = new Set([
  'server_error',
  'server_is_overloaded',
  'rate_limit_exceeded',
  'slow_down',
]);

const REASONING_DELTA_EVENT_TYPES = new Set([
  'response.reasoning_text.delta',
  'response.reasoning_summary_text.delta',
  'response.reasoning.delta',
  'response.thought.delta',
  'response.reasoning_summary_part.added',
]);

const REASONING_DONE_EVENT_TYPES = new Set([
  'response.reasoning_text.done',
  'response.reasoning_summary_text.done',
]);

/**
 * Responses 兼容网关的 reasoning.effort：保留自定义取值。
 * 未填才回退 medium（开思考时必须带 effort 字段）。
 */
function resolveResponsesReasoningEffort(effort: string | undefined): string {
  const trimmed = effort?.trim();
  return trimmed || 'medium';
}

function toResponsesAssistantMessage(content: string): {
  type: 'message';
  role: 'assistant';
  content: Array<{ type: 'output_text'; text: string }>;
} {
  return {
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text: content }],
  };
}

function extractStreamText(chunk: ResponseStreamChunk): string {
  if (typeof chunk.delta === 'string') return chunk.delta;
  if (chunk.delta && typeof chunk.delta === 'object') {
    if (typeof chunk.delta.text === 'string') return chunk.delta.text;
    if (typeof chunk.delta.content === 'string') return chunk.delta.content;
  }
  if (typeof chunk.text === 'string') return chunk.text;
  if (typeof chunk.part?.text === 'string') return chunk.part.text;
  return '';
}

function extractReasoningFromOutputItem(item: ResponseOutputItem): string {
  let text = '';
  if (typeof item.summary === 'string') {
    text += item.summary;
  } else if (Array.isArray(item.summary)) {
    for (const part of item.summary) {
      if (typeof part?.text === 'string') text += part.text;
    }
  }
  if (typeof item.text === 'string') {
    text += item.text;
  }
  if (Array.isArray(item.content)) {
    for (const part of item.content) {
      if (
        part.type === 'reasoning_text' ||
        part.type === 'reasoning' ||
        part.type === 'summary_text'
      ) {
        text += part.text ?? '';
      }
    }
  }
  return text;
}

function appendReasoningDelta(
  current: string,
  delta: string,
  onEvent: (event: IChatStreamEvent) => void
): string {
  if (!delta) return current;
  onEvent({ type: 'reasoning-delta', delta });
  return current + delta;
}

function appendUniqueText(
  current: string,
  incoming: string,
  onDelta: (delta: string) => void,
): string {
  if (!incoming) return current;
  if (!current) {
    onDelta(incoming);
    return incoming;
  }
  if (incoming === current || current.includes(incoming)) return current;
  if (incoming.startsWith(current)) {
    const remainder = incoming.slice(current.length);
    if (remainder) onDelta(remainder);
    return incoming;
  }
  return current;
}

// 先按顺序合并完整 output，再与流式增量比较。逐项去重会漏掉第二条消息或相同文本。
function collectResponseOutput(output: ResponseOutputItem[], states: ResponsesToolCallState[]) {
  let content = '';
  let reasoningContent = '';
  let finishReason: string | undefined;
  for (const item of output) {
    if (item.type === 'reasoning' || item.type === 'reasoning_summary') {
      reasoningContent += extractReasoningFromOutputItem(item);
    } else if (item.type === 'message' || item.role === 'assistant') {
      const { text, refused } = readChatText(item);
      content += text;
      if (refused) finishReason = mergeFinishReason(finishReason, 'refusal');
      if (Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part.type === 'reasoning_text' || part.type === 'reasoning') {
            reasoningContent += part.text ?? '';
          }
        }
      }
    } else if (item.type === 'function_call') {
      if (item.status && item.status !== 'completed') finishReason = 'incomplete';
      upsertResponsesToolCall(states, {
        phase: 'snapshot', callId: item.call_id, itemId: item.id, name: item.name, argumentsText: item.arguments,
      });
    }
  }
  return { content, reasoningContent, finishReason };
}

/** 流式和非流式共用截断判断。先检查输出上限，再解析工具参数，避免执行残缺调用。 */
function finalizeChoice(input: {
  streamProvider?: string;
  content: string;
  reasoningContent: string;
  toolCallStates: ResponsesToolCallState[];
  status?: string;
  incompleteReason?: string;
  finishReason?: string;
  outputTokens: number;
  body: Record<string, unknown>;
}): IChatResponse['choices'][number] {
  const { status, finishReason, body, outputTokens, toolCallStates } = input;
  const atLimit = !status && !finishReason && reachedRequestOutputLimit(body, outputTokens);
  const truncated = status === 'incomplete' || finishReason === 'length' || atLimit;
  if (!truncated || finishReason !== 'incomplete') {
    checkCompletion('response', finishReason, input.content, toolCallStates.length > 0);
  }
  const toolCalls = truncated ? undefined : finalizeStreamingToolCalls(
    input.streamProvider ? orderedResponsesCalls(toolCallStates) : toolCallStates.filter(state => state.name.trim()),
    input.streamProvider,
  );
  return {
    message: {
      role: 'assistant',
      content: input.content,
      reasoningContent: input.reasoningContent || undefined,
      toolCalls,
    },
    finishReason: truncated ? 'length' : toolCalls ? 'tool_calls'
      : finishReason === 'refusal' ? 'stop' : finishReason ?? (status === 'completed' ? 'stop' : 'unknown'),
    ...(truncated && {
      outputTruncation: {
        reason: finishReason === 'length' ? finishReason :
          input.incompleteReason ?? (atLimit ? 'output_token_limit' : 'incomplete'),
        maxOutputTokens: getRequestOutputTokenLimit(body),
      },
    }),
  };
}

export class ResponseProvider extends BaseLLMProvider {
  name = 'response';
  models = ['gpt-5.6-luna', 'gpt-6.3-astra', 'gpt-6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol', 'doubao-seed-2-1-pro-260628'];

  private readonly opencodeSessionId: string;
  private readonly usesOfficialApi: boolean;

  constructor(config: ProviderConfig) {
    super({
      ...config,
      baseURL: config.baseURL ?? 'https://api.openai.com/v1',
    });
    this.usesOfficialApi = isOfficialApiHost(this.config.baseURL, 'api.openai.com');
    this.opencodeSessionId = resolveOpencodeSessionId(config.sessionId);
  }

  /** OpenCode 网关强制要求会话路由头（缺失 → 400 MissingSessionID），
   *  并要求客户端以专属 User-Agent 标识自己（而非通用 HTTP 库默认值）。
   *  其余 Responses 兼容网关不注入任何额外头。 */
  private requestHeaders(): Record<string, string> {
    return applyOpencodeGatewayHeaders(
      {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.config.apiKey}`,
      },
      {
        baseURL: this.config.baseURL,
        sessionId: this.opencodeSessionId,
        sessionClient: this.config.sessionClient,
      }
    );
  }

  private responseError(error: ResponseError | null | undefined, fallback: string) {
    const code = typeof error?.code === 'string' ? error.code.trim().toLowerCase() : '';
    const kind = code || (typeof error?.type === 'string' ? error.type.trim().toLowerCase() : '');
    const detail = error?.message || fallback;
    return new ProviderRequestError({
      provider: this.name,
      message: this.safeErrorText(code ? `${code}: ${detail}` : detail),
      retriable: !!kind &&
        ![code, error?.type].some(isBillingErrorCode) &&
        (RETRIABLE_RESPONSES_ERROR_CODES.has(kind) || isRetriableStreamErrorType(kind)),
    });
  }

  private checkResponseStatus(response: ResponseObject | undefined, status = response?.status): void {
    if (status === 'cancelled' || status === 'canceled') {
      throw new ProviderRequestError({
        provider: this.name,
        message: this.safeErrorText(response?.error?.message || 'Responses API response was cancelled by the server'),
      });
    }
    if (status === 'failed' || response?.error) {
      throw this.responseError(response?.error, 'Responses API response failed');
    }
    if (status === 'in_progress' || status === 'queued') {
      throw new ProviderRequestError({ provider: this.name, message: 'Responses API response is not complete' });
    }
    const reason = response?.incomplete_details?.reason;
    if (status === 'incomplete' && reason && reason !== 'max_output_tokens') {
      throw new ProviderRequestError({
        provider: this.name,
        message: this.safeErrorText(`Responses API response was incomplete: ${reason}`),
      });
    }
  }

  async streamChat(
    request: IChatRequest,
    onEvent: (event: IChatStreamEvent) => void,
    signal?: AbortSignal
  ): Promise<IChatResponse> {
    const url = providerEndpoint(this.config.baseURL, 'responses');
    const payload = this.buildPayload(request, true);
    const body = this.applyRequestBodyOverrides(payload);

    log.info('LLM Responses API request started', {
      model: payload.model,
      stream: true,
      inputCount: payload.input.length,
    });

    return withStreamIdleRetry(
      async () => {
        const response = await this.fetchWithRetry(
          url,
          {
            method: 'POST',
            headers: this.requestHeaders(),
            body: sortedStringify(body),
          },
          signal,
          this.requestRetryEvents(onEvent)
        );

        const textEvents = streamTextEvents(this.name, onEvent);
        let responseId = '';
        let content = '';
        let reasoningContent = '';
        let finishReason: string | undefined;
        let usage: OpenAICompatibleUsage | undefined;
        let sawDone = false;
        // 终止事件携带的最终状态；兼容端点也可能只发 [DONE]。
        // 网关截断时可能缺失——缺失时靠 usage 输出 token 达顶作为截断证据。
        let responseStatus: string | undefined;
        let incompleteReason: string | undefined;
        const toolCallStates: ResponsesToolCallState[] = [];

        try {
          await readSseStream(response, (rawData) => {
            // 进度协议：只有真实输出（content/reasoning/tool-call）才续命空闲
            // 超时；心跳/usage/response.created 等元数据不算（心跳不续命）。
            let progress = false;
            const emit = (event: IChatStreamEvent): void => {
              if (event.type === 'content-delta' || event.type === 'reasoning-delta') {
                progress = true;
              }
              textEvents.emit(event);
            };
            if (rawData === '[DONE]') {
              sawDone = true;
              return 'done';
            }

            const chunk = parseSseChunk<ResponseStreamChunk>(this.name, rawData, toolCallStates.length > 0);
            if (!chunk) return false;

            if (chunk.error || chunk.type === 'error') {
              throw this.responseError(chunk.error ?? chunk, 'Responses API stream error');
            }

            // 1. Response metadata
            if (chunk.id) {
              responseId = chunk.id;
            }
            if (chunk.response?.id) {
              responseId = chunk.response.id;
            }

            const eventType = chunk.type ?? '';
            if (eventType === 'response.refusal.delta' || eventType === 'response.refusal.done'
              || chunk.part?.type === 'refusal') {
              finishReason = mergeFinishReason(finishReason, 'refusal');
            }

            // 2. Output item tracking
            if (
              (eventType === 'response.output_item.added' || eventType === 'response.output_item.done') &&
              chunk.item
            ) {
              if (chunk.item.type === 'function_call') {
                if (chunk.item.status && chunk.item.status !== 'completed' &&
                    (eventType === 'response.output_item.done' || chunk.item.status !== 'in_progress')) {
                  finishReason = mergeFinishReason(finishReason, 'incomplete');
                }
                upsertResponsesToolCall(toolCallStates, {
                  phase: eventType === 'response.output_item.added' ? 'added' : 'done',
                  outputIndex: chunk.output_index,
                  callId: chunk.item.call_id,
                  itemId: chunk.item.id,
                  name: chunk.item.name,
                  argumentsText: chunk.item.arguments,
                });
                progress = true;
              } else if (chunk.item.type === 'reasoning' || chunk.item.type === 'reasoning_summary') {
                reasoningContent = appendUniqueText(
                  reasoningContent,
                  extractReasoningFromOutputItem(chunk.item),
                  (delta) => emit({ type: 'reasoning-delta', delta }),
                );
              } else if (chunk.item.type === 'message' || chunk.item.role === 'assistant') {
                const { text, refused } = readChatText(chunk.item);
                if (refused) finishReason = mergeFinishReason(finishReason, 'refusal');
                content = appendUniqueText(
                  content,
                  text,
                  (delta) => emit({ type: 'content-delta', delta }),
                );
              }
            }

            // 3. Text delta
            if (
              eventType === 'response.output_text.delta' ||
              eventType === 'response.text.delta' ||
              eventType === 'response.refusal.delta'
            ) {
              const delta = extractStreamText(chunk);
              if (delta) {
                content += delta;
                emit({ type: 'content-delta', delta });
              }
            } else if (
              eventType === 'response.output_text.done' ||
              eventType === 'response.text.done' ||
              eventType === 'response.refusal.done'
            ) {
              content = appendUniqueText(
                content, chunk.refusal ?? extractStreamText(chunk), (delta) => emit({ type: 'content-delta', delta }),
              );
            }

            // 4. Reasoning delta / done
            if (REASONING_DELTA_EVENT_TYPES.has(eventType)) {
              reasoningContent = appendReasoningDelta(reasoningContent, extractStreamText(chunk), emit);
            } else if (REASONING_DONE_EVENT_TYPES.has(eventType)) {
              reasoningContent = appendUniqueText(
                reasoningContent, extractStreamText(chunk), delta => emit({ type: 'reasoning-delta', delta }),
              );
            }

            // 5. Function call arguments delta / done
            if (
              eventType === 'response.function_call_arguments.delta' ||
              eventType === 'response.function_call.delta' ||
              eventType === 'response.function_call_arguments.done'
            ) {
              const done = eventType === 'response.function_call_arguments.done';
              const text = done ? chunk.arguments : extractStreamText(chunk);
              if (text) {
                upsertResponsesToolCall(toolCallStates, {
                  phase: done ? 'done' : 'delta', outputIndex: chunk.output_index,
                  callId: chunk.call_id, itemId: chunk.item_id, name: chunk.name, argumentsText: text,
                });
                progress = true;
              }
            }

            // 6. Response termination
            if (
              eventType === 'response.completed' ||
              eventType === 'response.done' ||
              eventType === 'response.incomplete' ||
              eventType === 'response.failed' ||
              eventType === 'response.cancelled' ||
              eventType === 'response.canceled'
            ) {
              sawDone = true;
              // Some compatible endpoints send completed/done without a status.
              // Keep the token-based fallback for those responses.
              const eventStatus = eventType === 'response.completed' || eventType === 'response.done'
                ? responseStatus
                : eventType.slice('response.'.length);
              this.checkResponseStatus(chunk.response);
              // A negative event is authoritative even if a gateway attaches
              // a stale snapshot that still says "completed".
              if (eventStatus && eventStatus !== chunk.response?.status) {
                this.checkResponseStatus(chunk.response, eventStatus);
              }
              responseStatus = eventStatus ?? chunk.response?.status;
              incompleteReason = chunk.response?.incomplete_details?.reason ?? incompleteReason;
              if (Array.isArray(chunk.response?.output)) {
                const complete = collectResponseOutput(chunk.response.output, toolCallStates);
                finishReason = mergeFinishReason(finishReason, complete.finishReason);
                reasoningContent = appendUniqueText(
                  reasoningContent, complete.reasoningContent, delta => emit({ type: 'reasoning-delta', delta }),
                );
                content = appendUniqueText(
                  content, complete.content, delta => emit({ type: 'content-delta', delta }),
                );
              }
            }

            // 7. Compatible choices fallback
            if (chunk.choices?.length) {
              for (const [index, choice] of chunk.choices.entries()) {
                if ((choice.index ?? index) !== 0) continue;
                finishReason = mergeFinishReason(finishReason, choice.finish_reason);
                const delta = choice.delta ?? choice.message;
                if (!delta) continue;

                const { text, refused } = readChatText(delta);
                if (refused) finishReason = mergeFinishReason(finishReason, 'refusal');
                if (text) {
                  content += text;
                  emit({ type: 'content-delta', delta: text });
                }

                const reasoningDelta = delta.reasoning_content ?? delta.reasoning;
                if (reasoningDelta) {
                  reasoningContent += reasoningDelta;
                  emit({ type: 'reasoning-delta', delta: reasoningDelta });
                }

                if (delta.tool_calls?.length) {
                  applyStreamingToolCallDeltas(toolCallStates, delta.tool_calls, this.name);
                  progress = true;
                }
              }
            }

            const chunkUsage = chunk.response?.usage ?? chunk.usage;
            if (chunkUsage) {
              usage = mergeOpenAIUsage(usage, chunkUsage);
            }

            return sawDone ? 'done' : progress;
          }, signal, {
            idleTimeoutMs: this.config.idleTimeoutMs,
            waitNotifyIntervalMs: this.config.waitNotifyIntervalMs,
            onWait: (waitMs) => onEvent({ type: 'stream-wait', waitMs }),
          });
        } catch (err) {
          rethrowStreamError(this.name, err, this.config);
        }

        // 流干净地结束但没有任何终止信号（Responses 终止事件或 choices
        // finish_reason）：典型是中转/网关截断后直接关连接。即使已发出部分内容
        // 也绝不能当正常完成处理——抛可重试错误走流层重试（部分内容由
        // stream-restart 流程丢弃）。usage 不算终止信号：截断流常常先发 usage。
        if (!sawDone && !finishReason) {
          throw new ProviderRequestError({
            provider: this.name,
            message: 'Stream ended prematurely: no completion event or finish_reason received',
            retriable: true,
          });
        }

        textEvents.finish();
        const normalizedUsage = normalizeOpenAICompatibleUsage(usage);
        const choice = finalizeChoice({
          streamProvider: this.name,
          content, reasoningContent, toolCallStates, status: responseStatus, incompleteReason,
          finishReason, body, outputTokens: normalizedUsage.output_tokens,
        });
        const result: IChatResponse = {
          id: responseId, choices: [choice], usage: normalizedUsage,
        };

        log.info('LLM Responses API request completed', {
          model: payload.model,
          stream: true,
          finishReason: choice.finishReason,
          inputTokens: result.usage?.input_tokens ?? 0,
          outputTokens: result.usage?.output_tokens ?? 0,
        });

        return result;
      },
      this.streamRetryOptions(onEvent, signal)
    );
  }

  async chat(request: IChatRequest, signal?: AbortSignal): Promise<IChatResponse> {
    const url = providerEndpoint(this.config.baseURL, 'responses');
    const payload = this.buildPayload(request, false);
    const body = this.applyRequestBodyOverrides(payload);

    log.info('LLM Responses API non-streaming request started', {
      inputCount: payload.input.length,
      model: payload.model,
      stream: false,
    });

    const data = await this.fetchJson<ResponseObject>(
      url,
      {
        method: 'POST',
        headers: this.requestHeaders(),
        body: sortedStringify(body),
      },
      signal,
    );

    log.info('LLM Responses API non-streaming request completed', {
      model: payload.model,
      stream: false,
      inputTokens: data.usage?.input_tokens ?? 0,
      outputTokens: data.usage?.output_tokens ?? 0,
    });

    return this.transformResponse(data, body);
  }

  private transformResponse(data: ResponseObject, body: Record<string, unknown>): IChatResponse {
    this.checkResponseStatus(data);
    const toolCallStates: ResponsesToolCallState[] = [];
    let finishReason: string | undefined;
    let content = '';
    let reasoningContent = '';
    if (Array.isArray(data.output) && data.output.length > 0) {
      ({ content, reasoningContent, finishReason } = collectResponseOutput(data.output, toolCallStates));
    } else if (data.choices?.length) {
      const choice = data.choices[0];
      const message = choice.message;
      const { text, refused } = readChatText(message);
      content = text;
      finishReason = mergeFinishReason(refused ? 'refusal' : undefined, choice.finish_reason);
      reasoningContent = message.reasoning_content ?? '';
      for (const tc of message.tool_calls ?? []) {
        upsertResponsesToolCall(toolCallStates, {
          phase: 'snapshot', callId: tc.id, name: tc.function.name, argumentsText: tc.function.arguments,
        });
      }
    }

    const usage = normalizeOpenAICompatibleUsage(data.usage);
    const choice = finalizeChoice({
      content, reasoningContent, toolCallStates, status: data.status,
      incompleteReason: data.incomplete_details?.reason, finishReason, body, outputTokens: usage.output_tokens,
    });
    return {
      id: data.id || '',
      choices: [choice],
      usage,
      system_fingerprint: data.system_fingerprint,
    };
  }

  private buildPayload(request: IChatRequest, stream: boolean = false): {
    model: string;
    input: unknown[];
    stream: boolean;
    max_output_tokens: number;
    temperature?: number;
    top_p?: number;
    tools?: Array<{
      type: 'function';
      name: string;
      description: string;
      parameters: unknown;
      function?: { name: string; description: string; parameters: unknown };
    }>;
    thinking?: { type: string };
    reasoning?: { effort: string; summary?: string };
  } {
    const inputItems: unknown[] = [];

    for (const msg of request.messages) {
      if (msg.role === 'system') {
        inputItems.push({
          role: 'system',
          content: msg.content,
        });
      } else if (msg.role === 'user') {
        // 空 data 的图片（落盘引用未回填成功）跳过，避免构造出非法 image_url。
        const usableImages = (msg.images ?? []).filter((img) => Boolean(img.data));
        if (usableImages.length > 0) {
          const contentParts: Array<{ type: string; text?: string; image_url?: string }> = [];
          if (msg.content) {
            contentParts.push({ type: 'input_text', text: msg.content });
          }
          for (const img of usableImages) {
            contentParts.push({
              type: 'input_image',
              image_url: `data:${img.mediaType};base64,${img.data}`,
            });
          }
          inputItems.push({ role: 'user', content: contentParts });
        } else {
          inputItems.push({ role: 'user', content: msg.content });
        }
      } else if (msg.role === 'assistant') {
        if (msg.toolCalls && msg.toolCalls.length > 0) {
          if (msg.content) {
            inputItems.push(toResponsesAssistantMessage(msg.content));
          }
          for (const tc of msg.toolCalls) {
            const rawArgs = typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments);
            const callName = typeof tc.name === 'string' && tc.name.trim().length > 0 ? tc.name.trim() : 'tool';
            inputItems.push({
              type: 'function_call',
              call_id: tc.id || `call-${inputItems.length}`,
              name: callName,
              arguments: rawArgs,
            });
          }
        } else {
          inputItems.push(toResponsesAssistantMessage(msg.content ?? ''));
        }
      } else if (msg.role === 'tool') {
        const callId = msg.toolResult?.toolCallId || (msg.metadata?.toolCallId as string) || `call-${inputItems.length}`;
        const toolName = msg.metadata?.toolName || (msg.toolResult as { toolName?: string })?.toolName;
        inputItems.push({
          type: 'function_call_output',
          call_id: callId,
          ...(typeof toolName === 'string' && toolName.trim().length > 0 ? { name: toolName.trim() } : {}),
          output: msg.content,
        });
      }
    }

    const payload: {
      model: string;
      input: unknown[];
      stream: boolean;
      max_output_tokens: number;
      temperature?: number;
      top_p?: number;
      tools?: Array<{
        type: 'function';
        name: string;
        description: string;
        parameters: unknown;
        function?: { name: string; description: string; parameters: unknown };
      }>;
      thinking?: { type: string };
      reasoning?: { effort: string; summary?: string };
    } = {
      model: request.model,
      input: inputItems,
      stream,
      max_output_tokens: this.usesOfficialApi
        ? Math.max(16, sanitizeMaxTokens(request.maxTokens))
        : request.maxTokens ?? DEFAULT_MAX_TOKENS,
    };

    if (request.tools && request.tools.length > 0) {
      payload.tools = request.tools
        .filter((t) => typeof t?.name === 'string' && t.name.trim().length > 0)
        .map((t) => {
          const name = t.name.trim();
          const description = t.description || '';
          const parameters = t.parameters || { type: 'object', properties: {} };
          // Responses API 规范为扁平结构 { type: 'function', name, description,
          // parameters }——与 Chat Completions 的 function 包装相反。额外嵌套的
          // function 字段属非标准,严格网关可能 400,且会白白增大序列化体积。
          return {
            type: 'function' as const,
            name,
            description,
            parameters,
          };
        });
    }

    const { effort, allowsSampling } = responseReasoning(request, this.usesOfficialApi);

    if (allowsSampling && typeof request.temperature === 'number') {
      payload.temperature = request.temperature;
    }
    if (allowsSampling && typeof request.topP === 'number') {
      payload.top_p = request.topP;
    }

    if (effort) {
      payload.reasoning = effort === 'none' ? { effort } : { effort, summary: 'auto' };
    } else if (!this.usesOfficialApi && request.thinking) {
      const thinkingType = request.thinking.type || 'enabled';
      if (shouldSendThinkingType(request)) {
        payload.thinking = { type: thinkingType };
      }
      if (shouldSendReasoningEffort(request)) {
        payload.reasoning = {
          effort: resolveResponsesReasoningEffort(request.thinking.reasoningEffort),
          summary: 'auto',
        };
      }
    }

    // OpenCode Go 网关：开启会话级缓存路由、关闭服务端存储（与 x-opencode-* 头配套）。
    const extra: Record<string, unknown> = {};
    if (isOpencodeGatewayBase(this.config.baseURL)) {
      extra.prompt_cache_key = true;
      extra.store = false;
    }

    return { ...payload, ...extra };
  }
}
