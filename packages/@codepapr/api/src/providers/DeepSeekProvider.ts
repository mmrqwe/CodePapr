/**
 * DeepSeekProvider: DeepSeek API 适配器（缓存优化的核心）
 *
 * DeepSeek 默认启用自动前缀缓存：
 * - 后续请求只有完整匹配已落盘前缀单元时才会命中
 * - 官方统计字段为 usage.prompt_cache_hit_tokens / prompt_cache_miss_tokens
 * - 旧兼容字段 cache_hit_tokens / cache_miss_tokens 仅作回退
 */

import {
  IChatRequest,
  IChatResponse,
  IChatStreamEvent,
} from '@codepapr/types';
import { Logger, sortedStringify } from '@codepapr/common';
import { BaseLLMProvider, ProviderConfig, ProviderRequestError, providerEndpoint } from './ILLMProvider';
import {
  buildOpenAICompatibleMessages,
  isReasoningRoundTripError,
  withReasoningRoundTripFallback,
} from './reasoningRoundTrip';
import {
  applyStreamingToolCallDeltas,
  type StreamingToolCallState,
  throwIfChatError,
  readSseStream,
  parseSseChunk,
  rethrowStreamError,
  withStreamIdleRetry,
} from './streaming';
import { streamTextEvents } from './streamUnicode';
import { DEFAULT_MAX_TOKENS } from '../tokenLimits';
import { readTokenCount } from '../response/tokenCount';
import { mergeOpenAIUsage, promptCacheBuckets, type OpenAICompatibleUsage } from './openAIUsage';
import { shouldSendReasoningEffort, shouldSendThinkingType } from './thinkingPayload';
import { finalizeChatChoice, normalizeChatChoices, type ChatChoice } from './chatChoice';
import { mergeFinishReason, readChatText, type ChatText } from './completionStatus';

const log = new Logger('DeepSeekProvider');

function isLegacyReasonerModel(model: string): boolean {
  return /reasoner/i.test(model);
}

interface DeepSeekUsageStats {
  promptCacheHitTokens: number;
  promptCacheMissTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  inputTokens: number;
  outputTokens: number;
}

function normalizeDeepSeekUsage(
  usage: DeepSeekResponse['usage'] | undefined
): DeepSeekUsageStats {
  const { hit, miss } = promptCacheBuckets(usage);
  const total = readTokenCount(usage?.prompt_tokens);
  const nested = readTokenCount(usage?.prompt_tokens_details?.cached_tokens) ?? 0;
  const promptCacheHitTokens = hit ?? Math.min(nested, total ?? nested);
  const promptCacheMissTokens = miss ?? Math.max((total ?? 0) - promptCacheHitTokens, 0);

  return {
    promptCacheHitTokens,
    promptCacheMissTokens,
    cacheReadInputTokens: promptCacheHitTokens,
    cacheCreationInputTokens: 0,
    inputTokens: promptCacheMissTokens,
    outputTokens: readTokenCount(usage?.completion_tokens) ?? 0,
  };
}

interface DeepSeekResponse {
  id: string;
  choices: ChatChoice[];
  usage?: OpenAICompatibleUsage;
  system_fingerprint?: string;
}

interface DeepSeekStreamChunk {
  id?: string;
  choices?: Array<{
    index: number;
    message?: ChatChoice['message'];
    delta?: ChatText & {
      reasoning_content?: string;
      /** 兼容个别中继以下发思考内容的别名字段。 */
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
  usage?: DeepSeekResponse['usage'];
  system_fingerprint?: string;
  /** 中转/网关以 SSE data 下发的确定性错误对象（鉴权失败/欠费/上下文超限等）。
   *  官方 API 走 HTTP 4xx，此字段主要面向兼容中转——不分类会被当成
   *  「流提前结束」无限重连（见 streamChatCore 的处理注释）。 */
  error?: {
    code?: string;
    message?: string;
    type?: string;
  };
}

export class DeepSeekProvider extends BaseLLMProvider {
  name = 'deepseek';
  models = ['deepseek-v4-pro', 'deepseek-flash'];

  constructor(config: ProviderConfig) {
    super({
      ...config,
      baseURL: config.baseURL ?? 'https://api.deepseek.com/v1',
    });
  }

  async streamChat(
    request: IChatRequest,
    onEvent: (event: IChatStreamEvent) => void,
    signal?: AbortSignal
  ): Promise<IChatResponse> {
    return withReasoningRoundTripFallback(
      request,
      (effective) => this.streamChatCore(effective, onEvent, signal),
      () => {
        log.warn('DeepSeek 400: reasoning_content round-trip rejected; retrying this request with thinking disabled');
      },
      (err) => isReasoningRoundTripError(err) && request.thinking?.type === 'enabled' && !isLegacyReasonerModel(request.model)
    );
  }

  private async streamChatCore(
    request: IChatRequest,
    onEvent: (event: IChatStreamEvent) => void,
    signal?: AbortSignal
  ): Promise<IChatResponse> {
    const url = providerEndpoint(this.config.baseURL, 'chat/completions');
    const payload = this.buildPayload(request, true);
    const body = this.applyRequestBodyOverrides(payload);

    log.info('LLM request started', {
      model: payload.model,
      stream: true,
      messageCount: payload.messages.length,
    });

    return withStreamIdleRetry(
      async () => {
        const response = await this.fetchWithRetry(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.config.apiKey}`,
          },
          body: sortedStringify(body),
        }, signal, this.requestRetryEvents(onEvent));

        const textEvents = streamTextEvents(this.name, onEvent);
        let responseId = '';
        let content = '';
        let reasoningContent = '';
        let finishReason: string | undefined;
        let usage: DeepSeekResponse['usage'];
        let systemFingerprint: string | undefined;
        let sawDone = false;
        const toolCallStates: StreamingToolCallState[] = [];

        try {
          await readSseStream(response, (payloadLine) => {
            // 进度协议：只有真实输出（reasoning/content/tool-call delta）才返回
            // true；心跳/usage 等空载荷不续命空闲超时（心跳不算数据）。
            let progress = false;
            if (payloadLine === '[DONE]') {
              sawDone = true;
              return 'done';
            }

            const chunk = parseSseChunk<DeepSeekStreamChunk>(this.name, payloadLine, toolCallStates.length > 0);
            if (!chunk) return false;
            responseId = chunk.id ?? responseId;
            if (chunk.usage) {
              usage = mergeOpenAIUsage(usage, chunk.usage);
            }
            systemFingerprint = chunk.system_fingerprint ?? systemFingerprint;

            throwIfChatError(this.name, chunk, this.config);

            for (const [index, choice] of (chunk.choices ?? []).entries()) {
              // Agent 只消费候选 0，不能拼入其它候选的文本或工具。
              if ((choice.index ?? index) !== 0) continue;
              finishReason = mergeFinishReason(finishReason, choice.finish_reason);
              const delta = choice.delta ?? choice.message;
              if (!delta) continue;

              const reasoningDelta = delta.reasoning_content ?? delta.reasoning;
              if (reasoningDelta) {
                reasoningContent += reasoningDelta;
                textEvents.emit({ type: 'reasoning-delta', delta: reasoningDelta });
                progress = true;
              }

              const { text, refused } = readChatText(delta);
              if (refused) finishReason = mergeFinishReason(finishReason, 'refusal');
              if (text) {
                content += text;
                textEvents.emit({ type: 'content-delta', delta: text });
                progress = true;
              }

              if (delta.tool_calls?.length) {
                applyStreamingToolCallDeltas(toolCallStates, delta.tool_calls, this.name);
                progress = true;
              }
            }

            return progress;
          }, signal, {
            idleTimeoutMs: this.config.idleTimeoutMs,
            waitNotifyIntervalMs: this.config.waitNotifyIntervalMs,
            onWait: (waitMs) => onEvent({ type: 'stream-wait', waitMs }),
          });
        } catch (err) {
          rethrowStreamError(this.name, err, this.config);
        }

        // 流干净地结束但没有任何终止信号（[DONE]/finish_reason）：
        // 典型是中转/网关把响应截断后直接关闭连接。此时内容不完整，绝不能当
        // 正常完成处理，按流层预算重连。
        // 注意：usage 不算终止信号——截断流常常先发 usage 再掐断连接，
        // 若放行，部分内容会被当成正常完成返回，且 finish_reason 缺失导致
        // 输出截断绕过 Agent 侧的 length 守卫。
        if (!sawDone && !finishReason) {
          throw new ProviderRequestError({
            provider: this.name,
            message: 'Stream ended prematurely: no [DONE]/finish_reason received',
            retriable: true,
          });
        }

        textEvents.finish();
        const normalizedUsage = normalizeDeepSeekUsage(usage);

        const choice = finalizeChatChoice({
          provider: this.name, stream: true,
          content, reasoningContent, toolCallStates, finishReason,
        }, body, normalizedUsage.outputTokens);
        const result: IChatResponse = {
          id: responseId,
          choices: [choice],
          usage: {
            prompt_cache_hit_tokens: normalizedUsage.promptCacheHitTokens,
            prompt_cache_miss_tokens: normalizedUsage.promptCacheMissTokens,
            cache_read_input_tokens: normalizedUsage.cacheReadInputTokens,
            cache_creation_input_tokens: normalizedUsage.cacheCreationInputTokens,
            input_tokens: normalizedUsage.inputTokens,
            output_tokens: normalizedUsage.outputTokens,
          },
          system_fingerprint: systemFingerprint,
        };

        log.info('LLM request completed', {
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
    return withReasoningRoundTripFallback(
      request,
      (effective) => this.chatCore(effective, signal),
      () => {
        log.warn('DeepSeek 400: reasoning_content round-trip rejected; retrying this request with thinking disabled');
      },
      (err) => isReasoningRoundTripError(err) && request.thinking?.type === 'enabled' && !isLegacyReasonerModel(request.model)
    );
  }

  private async chatCore(request: IChatRequest, signal?: AbortSignal): Promise<IChatResponse> {
    const url = providerEndpoint(this.config.baseURL, 'chat/completions');
    const payload = this.buildPayload(request);

    log.info('LLM request started', {
      messageCount: payload.messages.length,
      model: payload.model,
      stream: false,
      thinking: payload.thinking,
      prefixHash: request.metadata?.prefixHash,
    });

    const body = this.applyRequestBodyOverrides(payload);
    const data = await this.fetchJson<DeepSeekResponse>(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.config.apiKey}`,
      },
      body: sortedStringify(body),
    }, signal);

    throwIfChatError(this.name, data, this.config);
    log.info('LLM request completed', {
      model: payload.model,
      stream: false,
      finishReason: data.choices[0]?.finish_reason,
      cacheHit: normalizeDeepSeekUsage(data.usage).promptCacheHitTokens,
      cacheMiss: normalizeDeepSeekUsage(data.usage).promptCacheMissTokens,
    });

    return this.transformResponse(data, body);
  }

  private buildPayload(request: IChatRequest, stream: boolean = false) {
    const supportsThinkingPayload = !isLegacyReasonerModel(request.model);

    // 统一处理 reasoning_content 回传 / 占位注入（见 reasoningRoundTrip.ts）：
    // - 带 tool_calls 且存有 reasoning 的 assistant 必须回传（与 thinking 开关、
    //   模型能力解耦），否则 API 400；
    // - 带 tool_calls 但缺失 reasoning 的 assistant 注入稳定占位符，thinking 不降级。
    return {
      model: request.model,
      messages: buildOpenAICompatibleMessages(request, { supportsThinkingPayload }),
      ...(supportsThinkingPayload &&
        request.thinking &&
        (request.thinking.type === 'disabled' || shouldSendThinkingType(request, 'thinking')) && {
          thinking: {
            type: request.thinking.type,
          },
        }),
      ...(supportsThinkingPayload &&
        shouldSendReasoningEffort(request, 'thinking') &&
        request.thinking?.reasoningEffort && {
          reasoning_effort: request.thinking.reasoningEffort,
        }),
      temperature: request.temperature ?? 0.7,
      top_p: request.topP ?? 0.9,
      max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
      ...(request.tools &&
        request.tools.length > 0 && {
          tools: request.tools
            .filter((t) => typeof t?.name === 'string' && t.name.trim().length > 0)
            .map((t) => {
              const name = t.name.trim();
              const description = t.description || '';
              const parameters = t.parameters || { type: 'object', properties: {} };
              // OpenAI 兼容规范:{ type: 'function', function: {...} };顶层重复的
              // name/description/parameters 属非标准字段,严格网关可能 400。
              return {
                type: 'function' as const,
                function: {
                  name,
                  description,
                  parameters,
                },
              };
            }),
        }),
      ...(stream && {
        stream: true,
        stream_options: {
          include_usage: true,
        },
      }),
    };
  }

  /**
   * 转换 DeepSeek 响应为统一格式
   */
  private transformResponse(data: DeepSeekResponse, body: Record<string, unknown>): IChatResponse {
    const normalizedUsage = normalizeDeepSeekUsage(data.usage);

    return {
      id: data.id,
      choices: normalizeChatChoices(data.choices, body, normalizedUsage.outputTokens, this.name),
      usage: {
        prompt_cache_hit_tokens: normalizedUsage.promptCacheHitTokens,
        prompt_cache_miss_tokens: normalizedUsage.promptCacheMissTokens,
        cache_read_input_tokens: normalizedUsage.cacheReadInputTokens,
        cache_creation_input_tokens: normalizedUsage.cacheCreationInputTokens,
        input_tokens: normalizedUsage.inputTokens,
        output_tokens: normalizedUsage.outputTokens,
      },
      system_fingerprint: data.system_fingerprint,
    };
  }
}
