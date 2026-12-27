/**
 * ClaudeProvider: Anthropic Claude API 适配器
 *
 * Claude 使用 cache_control 标记前缀以启用 Prompt Caching
 */

import {
  IChatRequest,
  IChatResponse,
  IChatStreamEvent,
  IToolCall,
} from '@codepapr/types';
import { Logger, sortedStringify } from '@codepapr/common';
import { BaseLLMProvider, ProviderConfig, ProviderRequestError, providerEndpoint } from './ILLMProvider';
import { checkCompletion, mergeFinishReason } from './completionStatus';
import {
  throwIfChatError,
  readSseStream,
  finalizeStreamingToolCalls,
  type StreamingToolCallState,
  sanitizeToolCallArguments,
  parseSseChunk,
  rejectBrokenToolBatch,
  rethrowStreamError,
  withStreamIdleRetry,
} from './streaming';
import { streamTextEvents } from './streamUnicode';
import { buildClaudeImageContent, ClaudeContentPart } from './imageContent';
import { DEFAULT_MAX_TOKENS } from '../tokenLimits';
import { readTokenCount } from '../response/tokenCount';
import { isOfficialApiHost } from './officialApi';
import { getRequestOutputTokenLimit } from './requestBodyOverrides';
import {
  applyOpencodeGatewayHeaders,
  resolveOpencodeSessionId,
} from './opencodeGateway';

const log = new Logger('ClaudeProvider');

/** Claude thinking 的思考预算（token）。Anthropic API 硬性要求
 *  thinking.enabled 时必须携带 budget_tokens（≥1024 且 < max_tokens），
 *  缺失立即 400 invalid_request_error——旧实现只发 {type:"enabled"}，任何
 *  调用方启用 thinking 都会当场 400。 */
export const CLAUDE_THINKING_BUDGET_TOKENS = 4096;

/** Anthropic 对 budget_tokens 的最小值硬约束。max_tokens 不超过该值时
 *  无法同时满足「budget ≥ 1024 且 budget < max_tokens」，只能降级关闭 thinking。 */
export const CLAUDE_THINKING_MIN_BUDGET_TOKENS = 1024;

function isPrefixSystemMessage(metadata: Record<string, unknown> | undefined): boolean {
  return metadata?.isPrefixSystem === true;
}

function isSystemMessage(message: IChatRequest['messages'][number]): boolean {
  return message.role === 'system' || isPrefixSystemMessage(message.metadata);
}

interface ClaudeResponse {
  id: string;
  type: 'message';
  role: 'assistant';
  content: Array<
    | { type: 'text'; text: string }
    | {
        type: 'tool_use';
        id: string;
        name: string;
        input: Record<string, unknown>;
      }
  >;
  model: string;
  stop_reason: string;
  usage?: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
}

function normalizeClaudeUsage(usage?: ClaudeResponse['usage'], prior?: ClaudeResponse['usage']) {
  return {
    input_tokens: readTokenCount(usage?.input_tokens) ?? prior?.input_tokens ?? 0,
    output_tokens: readTokenCount(usage?.output_tokens) ?? prior?.output_tokens ?? 0,
    cache_creation_input_tokens: readTokenCount(usage?.cache_creation_input_tokens) ?? prior?.cache_creation_input_tokens ?? 0,
    cache_read_input_tokens: readTokenCount(usage?.cache_read_input_tokens) ?? prior?.cache_read_input_tokens ?? 0,
  };
}

interface ClaudeStreamChunk {
  type:
    | 'message_start'
    | 'content_block_start'
    | 'content_block_delta'
    | 'content_block_stop'
    | 'message_delta'
    | 'message_stop'
    | 'ping'
    | 'error';
  message?: {
    id?: string;
    usage?: ClaudeResponse['usage'];
    stop_reason?: string;
  };
  stop_reason?: string;
  content_block?: {
    type: 'text' | 'tool_use';
    text?: string;
    id?: string;
    name?: string;
    input?: Record<string, unknown>;
  };
  delta?: {
    type?: 'text_delta' | 'input_json_delta';
    text?: string;
    partial_json?: string;
    stop_reason?: string;
  };
  index?: number;
  usage?: ClaudeResponse['usage'];
  /** error 事件：Anthropic 流式错误（invalid_request_error / authentication_error
   *  / overloaded_error 等）。旧实现完全没处理——确定性错误被当成「流干净结束但
   *  无终止信号」抛可重试错误，叠加流层无限重连永久卡死。 */
  error?: {
    code?: string;
    type: string;
    message: string;
  };
}

function getClaudeSystemPrompt(request: IChatRequest): string {
  return request.messages
    .filter((message) => isSystemMessage(message))
    .map((message) => message.content)
    .join('\n');
}

function shouldApplyPromptCache(request: IChatRequest): boolean {
  return request.cacheControl?.type === 'session' || request.cacheControl?.type === 'ephemeral';
}

type ClaudeToolResultPart = {
  type: 'tool_result';
  tool_use_id: string;
  content: string;
};

type ClaudeToolUsePart = {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
};

type ClaudeMessageBlock = ClaudeContentPart | ClaudeToolResultPart | ClaudeToolUsePart;

interface NormalizedClaudeMessage {
  role: 'user' | 'assistant';
  content: ClaudeMessageBlock[];
}

function buildClaudeMessageBlocks(
  message: IChatRequest['messages'][number]
): ClaudeMessageBlock[] {
  if (message.toolResult) {
    // 使用 message.content（MessageFactory.tool 已生成的纯文本/序列化结果）。
    // 不能对 toolResult.result 再做 sortedStringify：Agent 路径下 result 已是字符串，
    // 二次 JSON 编码会给全部内容套上引号与转义，损坏发给模型的工具结果。
    return [
      {
        type: 'tool_result',
        tool_use_id: message.toolResult.toolCallId,
        content: message.content,
      },
    ];
  }

  if (message.toolCalls) {
    const blocks: ClaudeMessageBlock[] = [];
    // Anthropic 拒绝空 text 块：工具调用回合 assistant 文本常为空，不能插入
    if (message.content) {
      blocks.push({ type: 'text', text: message.content });
    }
    for (const toolCall of message.toolCalls) {
      blocks.push({
        type: 'tool_use',
        id: toolCall.id,
        name: toolCall.name,
        input: sanitizeToolCallArguments(toolCall.arguments),
      });
    }
    return blocks;
  }

  const imageContent = buildClaudeImageContent(message.content, message.images);
  if (imageContent) {
    return imageContent;
  }

  return message.content ? [{ type: 'text', text: message.content }] : [];
}

function normalizeClaudeConversationMessages(request: IChatRequest): NormalizedClaudeMessage[] {
  const normalized: NormalizedClaudeMessage[] = [];

  for (const message of request.messages) {
    if (isSystemMessage(message)) {
      continue;
    }

    const role: 'user' | 'assistant' = message.role === 'assistant' ? 'assistant' : 'user';
    const blocks = buildClaudeMessageBlocks(message);
    // Anthropic 拒绝空 content：空消息直接跳过
    if (blocks.length === 0) {
      continue;
    }

    // Anthropic 要求 user/assistant 角色严格交替。并行工具调用会产生多条
    // 连续的 tool(→user) 消息，必须合并进同一个 content 数组，否则
    // 400 "roles must alternate"。
    const last = normalized[normalized.length - 1];
    if (last && last.role === role) {
      last.content.push(...blocks);
    } else {
      normalized.push({ role, content: [...blocks] });
    }
  }

  return normalized;
}

/** Anthropic 的输出耗尽信号是 `stop_reason: 'max_tokens'`，而 Agent 的截断续写
 * 守卫只认统一的 `'length'`（见 Agent.ts）。不做归一化时截断会被当正常完成：
 * 部分内容直接落日志、回合静默结束。Claude 开 thinking 时思考计入
 * max_tokens，截断概率更高。 */
function normalizeStopReason(stopReason: string | null | undefined): string {
  return stopReason === 'max_tokens' ? 'length' : stopReason ?? 'end_turn';
}

function buildAdaptiveThinkingOptions(request: IChatRequest, model: string, efforts: readonly string[]) {
  if (request.thinking?.type === 'enabled') {
    const effort = request.thinking.reasoningEffort?.trim().toLowerCase();
    const supportsEffort = effort && efforts.includes(effort);
    return {
      thinking: { type: 'adaptive', display: 'summarized' },
      ...(supportsEffort && { output_config: { effort } }),
    };
  }
  // These models default to thinking on and accept disabling it at the default effort.
  if (/^claude-(?:(?:opus|sonnet)-5(?:-\d{8})?$|haiku-5-5(?:-|$))/.test(model)) {
    return { thinking: { type: 'disabled' } };
  }
  return {};
}

export function usesClaudeAdaptiveThinking(model: string): boolean {
  return /^claude-(?:(?:opus|sonnet|haiku|fable|mythos)-(?:[5-9]\d*|4-[7-9])|mythos-preview)(?:-|$)/i.test(model.trim());
}

export const CLAUDE_ADAPTIVE_EFFORTS: readonly string[] = [
  'low', 'medium', 'high', 'xhigh', 'max',
];

/** Shared by the editor and wire format. A relay may use an official model name. */
export function claudeProfileOptions(
  baseURL: string | undefined, model: string, thinkingEnabled: boolean, maxTokens = DEFAULT_MAX_TOKENS,
) {
  const official = isOfficialApiHost(baseURL, 'api.anthropic.com');
  const adaptive = official && usesClaudeAdaptiveThinking(model);
  const efforts = adaptive && /^claude-mythos-preview/i.test(model.trim())
    ? CLAUDE_ADAPTIVE_EFFORTS.filter(effort => effort !== 'xhigh')
    : CLAUDE_ADAPTIVE_EFFORTS;
  const budget = thinkingEnabled && !adaptive && maxTokens > CLAUDE_THINKING_MIN_BUDGET_TOKENS
    ? { min: CLAUDE_THINKING_MIN_BUDGET_TOKENS, max: maxTokens - 1 }
    : undefined;
  const sampling = !official ? (thinkingEnabled ? 'fixed-temperature' : 'both')
    : adaptive ? 'omit' : budget ? 'manual' : 'single';
  return { efforts: adaptive ? efforts : undefined, budget, sampling } as const;
}

export class ClaudeProvider extends BaseLLMProvider {
  name = 'claude';
  models = [
    'claude-opus-5',
    'claude-sonnet-5',
    'claude-haiku-4-5',
  ];

  private readonly opencodeSessionId: string;

  constructor(config: ProviderConfig) {
    super({
      ...config,
      baseURL: config.baseURL ?? 'https://api.anthropic.com/v1',
    });
    this.opencodeSessionId = resolveOpencodeSessionId(config.sessionId);
  }

  /** 命中 opencode 网关（如 Go 的 /messages 端点）时注入会话契约头。 */
  private requestHeaders(): Record<string, string> {
    return applyOpencodeGatewayHeaders(
      {
        'Content-Type': 'application/json',
        'x-api-key': this.config.apiKey,
        'anthropic-version': '2023-06-01',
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
    const url = providerEndpoint(this.config.baseURL, 'messages');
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
        let finishReason = 'end_turn';
        let usage: ClaudeResponse['usage'];
        let sawTermination = false;
        const toolCallStates: StreamingToolCallState[] = [];
        let currentToolIndex = 0;

        try {
          await readSseStream(response, (payloadLine) => {
            // 进度协议：只有真实输出（text/tool-args delta、tool_use 块）才返回
            // true；心跳/usage/message_start 等元数据不续命空闲超时。
            let progress = false;
            const chunk = parseSseChunk<ClaudeStreamChunk>(this.name, payloadLine, toolCallStates.length > 0);
            if (!chunk) return false;
            // message_start 携带 input/cache token，message_delta 只携带
            // output_tokens：整体替换会丢掉 input/cache 统计，必须按字段合并。
            const chunkUsage = chunk.usage ?? chunk.message?.usage;
            if (chunkUsage) {
              usage = normalizeClaudeUsage(chunkUsage, usage);
            }

            throwIfChatError(this.name, chunk, this.config);
            const stop = chunk.delta?.stop_reason ?? chunk.message?.stop_reason ?? chunk.stop_reason;
            if (stop) {
              finishReason = mergeFinishReason(finishReason, normalizeStopReason(stop)) ?? finishReason;
              sawTermination = true;
            }

            if (chunk.type === 'message_start') {
              responseId = chunk.message?.id ?? responseId;
              return false;
            }

            // message_stop 是正常结束信号。
            if (chunk.type === 'message_stop') {
              sawTermination = true;
              return 'done';
            }

            if (chunk.type === 'content_block_start' && chunk.content_block?.type === 'text' && chunk.content_block.text) {
              content += chunk.content_block.text;
              textEvents.emit({ type: 'content-delta', delta: chunk.content_block.text });
              return true;
            }
            if (chunk.type === 'content_block_start' && chunk.content_block?.type === 'tool_use') {
              const index = chunk.index ?? toolCallStates.length;
              if (toolCallStates[index]) rejectBrokenToolBatch(this.name);
              currentToolIndex = index;
              toolCallStates[index] = {
                id: chunk.content_block.id?.trim() || `tool-call-${index}`,
                name: chunk.content_block.name ?? '',
                argumentsText:
                  chunk.content_block.input &&
                  Object.keys(chunk.content_block.input).length > 0
                    ? sortedStringify(chunk.content_block.input)
                    : '',
              };
              return true;
            }

            if (chunk.type === 'content_block_delta') {
              if (chunk.delta?.type === 'text_delta' && chunk.delta.text) {
                content += chunk.delta.text;
                textEvents.emit({ type: 'content-delta', delta: chunk.delta.text });
                progress = true;
                return progress;
              }

              if (chunk.delta?.type === 'input_json_delta') {
                const index = chunk.index ?? currentToolIndex;
                const current = toolCallStates[index] ?? {
                  id: `tool-call-${index}`,
                  name: '',
                  argumentsText: '',
                };
                toolCallStates[index] = {
                  ...current,
                  argumentsText: `${current.argumentsText}${chunk.delta.partial_json ?? ''}`,
                };
                progress = true;
              }
              return progress;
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

        // 流干净地结束但没有任何终止信号（message_stop / stop_reason）：
        // 典型是中转/网关把响应截断后直接关闭连接。此时内容不完整，绝不能当
        // 正常完成处理，按流层预算重连。
        if (!sawTermination) {
          throw new ProviderRequestError({
            provider: this.name,
            message: 'Stream ended prematurely: no message_stop/stop_reason received',
            retriable: true,
          });
        }

        textEvents.finish();
        checkCompletion(this.name, finishReason, content, toolCallStates.length > 0);
        return {
          id: responseId,
          choices: [
            {
              message: {
                role: 'assistant',
                content,
                toolCalls: finishReason === 'length' ? undefined : finalizeStreamingToolCalls(toolCallStates, this.name),
              },
              finishReason,
              ...(finishReason === 'length' ? {
                outputTruncation: { reason: 'max_tokens', maxOutputTokens: getRequestOutputTokenLimit(body) },
              } : {}),
            },
          ],
          usage: normalizeClaudeUsage(usage),
        };
      },
      this.streamRetryOptions(onEvent, signal)
    );
  }

  async chat(request: IChatRequest, signal?: AbortSignal): Promise<IChatResponse> {
    const url = providerEndpoint(this.config.baseURL, 'messages');
    const payload = this.buildPayload(request);

    log.info('LLM request started', {
      messageCount: payload.messages.length,
      model: payload.model,
      stream: false,
    });

    const data = await this.fetchJson<ClaudeResponse>(url, {
      method: 'POST',
      headers: this.requestHeaders(),
      body: sortedStringify(this.applyRequestBodyOverrides(payload)),
    }, signal);
    throwIfChatError(this.name, data, this.config);
    log.info('LLM request completed', {
      model: payload.model,
      stream: false,
      finishReason: data.stop_reason,
      inputTokens: data.usage?.input_tokens ?? 0,
      outputTokens: data.usage?.output_tokens ?? 0,
    });
    return this.transformResponse(data);
  }

  private buildPayload(request: IChatRequest, stream: boolean = false) {
    const systemPrompt = getClaudeSystemPrompt(request);
    const applyPromptCache = shouldApplyPromptCache(request);
    const model = request.model.trim().toLowerCase();
    const maxTokens = request.maxTokens ?? DEFAULT_MAX_TOKENS;
    const { efforts, budget, sampling: mode } = claudeProfileOptions(
      this.config.baseURL, model, request.thinking?.type === 'enabled', maxTokens,
    );

    let sampling: { temperature?: number; top_p?: number } = {};
    if (mode === 'both' || mode === 'fixed-temperature') {
      sampling = {
        temperature: mode === 'fixed-temperature' ? 1 : request.temperature ?? 0.7,
        top_p: request.topP ?? 0.9,
      };
    } else if (mode === 'manual') {
      if (request.topP !== undefined && request.topP >= 0.95 && request.topP <= 1) {
        sampling.top_p = request.topP;
      }
    } else if (mode === 'single') {
      if (request.temperature === undefined && request.topP !== undefined) {
        sampling.top_p = request.topP;
      } else {
        sampling.temperature = request.temperature ?? 0.7;
      }
    }

    return {
      model: request.model,
      max_tokens: maxTokens,
      ...sampling,
      system: systemPrompt
        ? [
            {
              type: 'text',
              text: systemPrompt,
              ...(applyPromptCache && {
                cache_control: { type: 'ephemeral' as const },
              }),
            },
          ]
        : undefined,
      messages: normalizeClaudeConversationMessages(request),
      ...(request.tools &&
        request.tools.length > 0 && {
          tools: request.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            input_schema: tool.parameters,
            ...(applyPromptCache && {
              cache_control: { type: 'ephemeral' as const },
            }),
          })),
        }),
      ...(efforts && buildAdaptiveThinkingOptions(request, model, efforts)),
      // Manual thinking requires 1024 <= budget_tokens < max_tokens.
      ...(budget && {
        thinking: {
          type: 'enabled' as const,
          budget_tokens: Math.min(
            Math.max(
              request.thinking?.budgetTokens ?? CLAUDE_THINKING_BUDGET_TOKENS,
              budget.min
            ),
            budget.max
          ),
        },
      }),
      ...(stream ? { stream: true } : {}),
    };
  }

  private transformResponse(data: ClaudeResponse): IChatResponse {
    // 提取文本内容
    const textParts = data.content
      .filter((c) => c.type === 'text')
      .map((c) => (c as { type: 'text'; text: string }).text);
    const content = textParts.join('\n');

    // 提取工具调用
    const toolCalls = data.content
      .filter((c) => c.type === 'tool_use')
      .map((c) => {
        const tu = c as {
          type: 'tool_use';
          id: string;
          name: string;
          input: Record<string, unknown>;
        };
        return {
          id: tu.id,
          name: tu.name,
          arguments: tu.input,
        } as IToolCall;
      });

    const finishReason = normalizeStopReason(data.stop_reason);
    checkCompletion(this.name, finishReason, content, toolCalls.length > 0);
    return {
      id: data.id,
      choices: [
        {
          message: {
            role: 'assistant' as const,
            content,
            toolCalls: toolCalls.length > 0 && finishReason !== 'length' ? toolCalls : undefined,
          },
          finishReason,
        },
      ],
      usage: normalizeClaudeUsage(data.usage),
    };
  }
}
