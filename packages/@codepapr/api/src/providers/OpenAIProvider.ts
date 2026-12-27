/**
 * OpenAIProvider: OpenAI 兼容的 API 适配器
 *
 * 用于 OpenAI 官方 API 及其他兼容服务（Azure OpenAI、本地模型等）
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
import {
  isOfficialApiHost,
  officialOpenAIReasoningEffort,
  supportsOfficialOpenAISampling,
} from './officialApi';
import { finalizeChatChoice, normalizeChatChoices, type ChatChoice } from './chatChoice';
import { mergeFinishReason, readChatText, type ChatText } from './completionStatus';
import { shouldSendReasoningEffort, shouldSendThinkingType } from './thinkingPayload';
import {
  applyOpencodeGatewayHeaders,
  resolveOpencodeSessionId,
} from './opencodeGateway';
import { mergeOpenAIUsage, normalizeOpenAICompatibleUsage, type OpenAICompatibleUsage } from './openAIUsage';

const log = new Logger('OpenAIProvider');

interface OpenAIResponse {
  id: string;
  choices: ChatChoice[];
  usage?: OpenAICompatibleUsage;
  system_fingerprint?: string;
}

interface OpenAIStreamChunk {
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
  usage?: OpenAIResponse['usage'];
  system_fingerprint?: string;
  /** OpenAI 兼容中转可能以 SSE data 下发 error 对象（鉴权/限流/上下文超限）。
   *  旧实现忽略它——流干净结束后被误判为瞬态断流，叠加无限重连永久卡死。 */
  error?: {
    code?: string;
    message?: string;
    type?: string;
  };
}

export class OpenAIProvider extends BaseLLMProvider {
  name = 'openai';
  models = ['gpt-5.6-luna', 'gpt-6.3-astra', 'gpt-6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol', 'gpt-5.3-codex'];

  private readonly opencodeSessionId: string;
  private readonly usesOfficialApi: boolean;

  constructor(config: ProviderConfig) {
    super({
      ...config,
      baseURL: (config.baseURL ?? 'https://api.openai.com/v1').trim(),
    });
    this.usesOfficialApi = isOfficialApiHost(this.config.baseURL, 'api.openai.com');
    this.opencodeSessionId = resolveOpencodeSessionId(config.sessionId);
  }

  /** 命中 opencode 网关（如 Zen/Go）时注入 x-opencode-session / User-Agent 契约头。 */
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

  async streamChat(
    request: IChatRequest,
    onEvent: (event: IChatStreamEvent) => void,
    signal?: AbortSignal
  ): Promise<IChatResponse> {
    return withReasoningRoundTripFallback(
      request,
      (effective) => this.streamChatCore(effective, onEvent, signal),
      () => {
        log.warn('OpenAI-compatible endpoint rejected reasoning_content round-trip (400); retrying this request with thinking disabled');
      }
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
          headers: this.requestHeaders(),
          body: sortedStringify(body),
        }, signal, this.requestRetryEvents(onEvent));

        const textEvents = streamTextEvents(this.name, onEvent);
        let responseId = '';
        let content = '';
        let reasoningContent = '';
        let finishReason: string | undefined;
        let usage: OpenAIResponse['usage'];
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

            const chunk = parseSseChunk<OpenAIStreamChunk>(this.name, payloadLine, toolCallStates.length > 0);
            if (!chunk) return false;

            throwIfChatError(this.name, chunk, this.config);

            responseId = chunk.id ?? responseId;
            if (chunk.usage) {
              usage = mergeOpenAIUsage(usage, chunk.usage);
            }
            systemFingerprint = chunk.system_fingerprint ?? systemFingerprint;

            for (const [index, choice] of (chunk.choices ?? []).entries()) {
              // Agent 只消费候选 0，不能拼入其它候选的文本或工具。
              if ((choice.index ?? index) !== 0) continue;
              finishReason = mergeFinishReason(finishReason, choice.finish_reason);
              const delta = choice.delta ?? choice.message;
              if (!delta) continue;

              const { text, refused } = readChatText(delta);
              if (refused) finishReason = mergeFinishReason(finishReason, 'refusal');
              if (text) {
                content += text;
                textEvents.emit({ type: 'content-delta', delta: text });
                progress = true;
              }

              const reasoningDelta = delta.reasoning_content ?? delta.reasoning;
              if (reasoningDelta) {
                reasoningContent += reasoningDelta;
                textEvents.emit({ type: 'reasoning-delta', delta: reasoningDelta });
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
        const normalizedUsage = normalizeOpenAICompatibleUsage(usage);
        const choice = finalizeChatChoice({
          provider: this.name, stream: true,
          content, reasoningContent, toolCallStates, finishReason,
        }, body, normalizedUsage.output_tokens);
        const result: IChatResponse = {
          id: responseId,
          choices: [choice],
          usage: normalizedUsage,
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
        log.warn('OpenAI-compatible endpoint rejected reasoning_content round-trip (400); retrying this request with thinking disabled');
      }
    );
  }

  private async chatCore(request: IChatRequest, signal?: AbortSignal): Promise<IChatResponse> {
    const url = providerEndpoint(this.config.baseURL, 'chat/completions');
    const payload = this.buildPayload(request);

    log.info('LLM request started', {
      messageCount: payload.messages.length,
      model: payload.model,
      stream: false,
    });

    const body = this.applyRequestBodyOverrides(payload);
    const data = await this.fetchJson<OpenAIResponse>(url, {
      method: 'POST',
      headers: this.requestHeaders(),
      body: sortedStringify(body),
    }, signal);
    throwIfChatError(this.name, data, this.config);
    log.info('LLM request completed', {
      model: payload.model,
      stream: false,
      finishReason: data.choices[0]?.finish_reason,
      inputTokens: data.usage?.prompt_tokens ?? 0,
      outputTokens: data.usage?.completion_tokens ?? 0,
    });
    return this.transformResponse(data, body);
  }

  private buildPayload(request: IChatRequest, stream: boolean = false) {
    const maxTokens = request.maxTokens ?? DEFAULT_MAX_TOKENS;
    const reasoningEffort = this.usesOfficialApi
      ? officialOpenAIReasoningEffort(request)
      : shouldSendReasoningEffort(request) ? request.thinking?.reasoningEffort : undefined;
    const supportsSampling = !this.usesOfficialApi ||
      supportsOfficialOpenAISampling(request.model, reasoningEffort);

    return {
      model: request.model,
      messages: buildOpenAICompatibleMessages(request, {
        supportsThinkingPayload: !this.usesOfficialApi,
        omitReasoningContent: this.usesOfficialApi,
      }),
      ...(supportsSampling && {
        temperature: request.temperature ?? 0.7,
        top_p: request.topP ?? 0.9,
      }),
      ...(this.usesOfficialApi ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
      ...(!this.usesOfficialApi && request.thinking &&
        shouldSendThinkingType(request) && {
          thinking: {
            type: request.thinking.type,
          },
        }),
      ...(reasoningEffort && { reasoning_effort: reasoningEffort }),
      ...(request.tools &&
        request.tools.length > 0 && {
          tools: request.tools
            .filter((t) => typeof t?.name === 'string' && t.name.trim().length > 0)
            .map((t) => {
              const name = t.name.trim();
              const description = t.description || '';
              const parameters = t.parameters || { type: 'object', properties: {} };
              // OpenAI 规范:{ type: 'function', function: { name, description, parameters } }。
              // 顶层再写一份 name/description/parameters 属非标准字段——官方端点
              // 会忽略,但严格的兼容网关可能 400,且 sortedStringify 会把双份字段
              // 全部序列化进缓存键/请求体。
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

  private transformResponse(data: OpenAIResponse, body: Record<string, unknown>): IChatResponse {
    const normalizedUsage = normalizeOpenAICompatibleUsage(data.usage);
    return {
      id: data.id,
      choices: normalizeChatChoices(data.choices, body, normalizedUsage.output_tokens, this.name),
      usage: normalizedUsage,
      system_fingerprint: data.system_fingerprint,
    };
  }
}
