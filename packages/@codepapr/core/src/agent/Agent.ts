/**
 * Agent: 主编排类
 *
 * 通过依赖注入接受 RequestBuilder 和 CacheValidator (避免与 @codepapr/api 形成循环依赖)
 *
 * 单轮流程:
 *  1. 追加用户消息到 AppendOnlyLog
 *  2. 重置 VolatileScratch
 *  3. RequestBuilder 8 点验证 + 构造请求
 *  4. Provider 发送请求
 *  5. CacheValidator 验证响应
 *  6. 追加 assistant 消息
 *  7. 若有工具调用：执行工具 -> 追加 tool 结果 -> 递归
 *  8. 记录缓存统计
 */

import {
  ILLMProvider,
  IAgentResponse,
  IChatStreamEvent,
  IToolCall,
  ICacheStatistics,
  IChatThinking,
  IChatRequest,
  ThinkingPayload,
  IImageContent,
  IChatResponse,
  ICacheValidation,
  IImmutablePrefix,
  IAppendOnlyLog,
  IToolDefinition,
  IMessage,
  ISubagentToolInvocation,
  QuestionData,
  IContextSnapshot,
  IContextMessageView,
  ContextStage,
  CompactionTrigger,
} from '@codepapr/types';
import { Logger, errorMessage as toErrorMessage, estimateTokens } from '@codepapr/common';
import { runToolBatch, type ToolCallRecord } from './toolBatch';
import { ToolLoopGuard } from './toolLoopGuard';
import { Session, mergeOptionalTokenCount } from './Session';
import { MessageFactory, redactImagePayloadsForTranscript, redactTranscriptOutputString } from '../message/Message';
import { Serializer } from '../cache/Serializer';
import {
  truncateToolOutput,
  stringifyToolResult,
  type ToolOutputTruncationOptions,
} from '../tool/toolOutputTruncation';
import {
  prepareHistorySummary,
  TOOL_SUMMARY_METADATA_KEY,
  type ToolContextConfig,
} from '../tool/toolOutputSummary';
import {
  buildContextBudgetBreakdown,
  ContextBudgetRejectedError,
  decideContextBudgetAction,
  type ContextBudgetBreakdown,
} from '../context/ContextBudget';
import { findLastUnconsumedImageIndex, uniqueToolCalls, type LogWireFootprint } from '../context/wireShape';

const log = new Logger('Agent');

const DEFAULT_TOOL_TIMEOUT_MS = 270_000;

export { PARALLEL_TOOL_CHUNK_SIZE } from './toolBatch';

/** 输出被 max_tokens 截断（finish_reason='length'）后，单回合自动续写的上限。
 *  防止无限续写。达到上限后保留已合并内容，并报告截断。 */
export const MAX_CONTINUATIONS_PER_ROUND = 12;

/** 截断续写时追加在请求尾部的指令（临时消息，不落日志）。 */
export const CONTINUATION_NUDGE =
  '你上一次的输出因达到最大输出长度而被截断。请从截断处继续输出，不要重复已经输出的内容。';

/** 模型返回空完成（无内容/无工具调用；仅有思考也算——见 isEmptyCompletion）
 *  时的退避重试延迟（毫秒）。空完成是瞬态故障，退避重发即可；绝不因空完成
 *  而静默结束回合。20 档逐次递增（5s→100s），与重试上限一一对应。 */
export const EMPTY_COMPLETION_RETRY_DELAYS_MS: readonly number[] = [
  5_000, 10_000, 15_000, 20_000, 25_000, 30_000, 35_000, 40_000, 45_000, 50_000,
  55_000, 60_000, 65_000, 70_000, 75_000, 80_000, 85_000, 90_000, 95_000, 100_000,
];

/** 连续空完成达到该次数后关闭 thinking 再试（思考输出异常是常见诱因）。 */
export const EMPTY_COMPLETION_DISABLE_THINKING_AFTER = 10;

/** 单回合空完成重试上限：超过后抛错终止回合。退避表 20 档逐次递增（共约
 *  17.5 分钟），等待期间用户可随时取消。无上限时 provider 持续返回空完成
 *  （模型配置错误/中转异常）会让 chat() 永久挂起并持续烧 token。 */
export const MAX_EMPTY_COMPLETION_RETRIES_PER_ROUND = 20;

/** Tools that can pause while waiting for a user folder-access decision. */
export const PERMISSION_WAITING_TOOL_TIMEOUTS: Readonly<Record<string, number>> = {
  read: Number.POSITIVE_INFINITY,
  list: Number.POSITIVE_INFINITY,
  read_image: Number.POSITIVE_INFINITY,
  write: Number.POSITIVE_INFINITY,
  edit: Number.POSITIVE_INFINITY,
  patch: Number.POSITIVE_INFINITY,
  bash: Number.POSITIVE_INFINITY,
  graph: Number.POSITIVE_INFINITY,
  lsp: Number.POSITIVE_INFINITY,
  diagnostics: Number.POSITIVE_INFINITY,
};

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
  onTimeout?: () => void
): Promise<T> {
  if (signal?.aborted) {
    // The handler may have synchronously cancelled its parent before returning.
    void promise.catch(() => undefined);
    return Promise.reject(new DOMException('已取消', 'AbortError'));
  }

  return new Promise<T>((resolve, reject) => {
    const state = { settled: false, timer: undefined as ReturnType<typeof setTimeout> | undefined };

    const onAbort = () => {
      if (state.timer !== undefined) clearTimeout(state.timer);
      if (!state.settled) {
        state.settled = true;
        reject(new DOMException('已取消', 'AbortError'));
      }
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    if (Number.isFinite(timeoutMs)) {
      state.timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        if (!state.settled) {
          state.settled = true;
          // 超时 ≠ 取消底层执行：让调用方有机会把取消信号下发给正在执行
          // 的工具（如杀掉 bash 子进程），否则工具会在后台继续跑完。
          onTimeout?.();
          reject(new Error(`工具执行超时 (${timeoutMs / 1000}s)`));
        }
      }, timeoutMs);
    }

    promise.then(
      (result) => {
        if (state.timer !== undefined) clearTimeout(state.timer);
        signal?.removeEventListener('abort', onAbort);
        if (!state.settled) {
          state.settled = true;
          resolve(result);
        }
      },
      (err) => {
        if (state.timer !== undefined) clearTimeout(state.timer);
        signal?.removeEventListener('abort', onAbort);
        if (!state.settled) {
          state.settled = true;
          reject(err);
        }
      }
    );
  });
}

export function buildRequestContextDebugText(request: IChatRequest, round: number): string {
  const debugPayload = {
    round,
    model: request.model,
    thinking: request.thinking,
    temperature: request.temperature,
    topP: request.topP,
    maxTokens: request.maxTokens,
    cacheControl: request.cacheControl,
    metadata: request.metadata,
    tools:
      request.tools?.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })) ?? [],
    // ADR-009：Recall 是 request-only，不得随 debug 快照持久化进 promptContent。
    messages: request.messages
      .filter((message) => message.metadata?.requestOnly !== true)
      .map((message) => ({
        role: message.role,
        content: message.content,
        ...(message.reasoningContent
          ? { reasoningContent: message.reasoningContent }
          : {}),
        ...(message.toolCalls
          ? {
              toolCalls: message.toolCalls.map((toolCall) => ({
                id: toolCall.id,
                name: toolCall.name,
                arguments: toolCall.arguments,
              })),
            }
          : {}),
        ...(message.toolResult
          ? {
              toolResult: {
                toolCallId: message.toolResult.toolCallId,
                result: message.toolResult.result,
                error: message.toolResult.error,
              },
            }
          : {}),
      })),
  };

  return JSON.stringify(debugPayload, null, 2);
}

function classifyContextStage(message: IMessage): ContextStage {
  const metadata = message.metadata ?? {};
  if (metadata.sessionBootstrap === true) {
    return 'session-state';
  }
  if (message.role === 'system' || metadata.isPrefixSystem === true) {
    return 'stable-prefix';
  }
  return 'conversation';
}

export interface ContextSnapshotSource {
  model: string;
  messages: IMessage[];
  tools?: IToolDefinition[];
}

export function buildContextSnapshot(request: ContextSnapshotSource, round: number): IContextSnapshot {
  const toolCallNameById = new Map<string, string>();

  const tokensByStage: Record<ContextStage, number> = {
    'stable-prefix': 0,
    'session-state': 0,
    conversation: 0,
  };

  const messages: IContextMessageView[] = request.messages.map((message) => {
    if (message.role === 'assistant') {
      toolCallNameById.clear();
      for (const call of message.toolCalls ?? []) toolCallNameById.set(call.id, call.name);
    }
    const stage = classifyContextStage(message);
    const estimatedTokens = estimateTokens(message.content ?? '');
    tokensByStage[stage] += estimatedTokens;

    const view: IContextMessageView = {
      role: message.role,
      content: message.content ?? '',
      stage,
      estimatedTokens,
      timestamp: message.timestamp,
    };

    if (typeof message.durationMs === 'number' && message.durationMs > 0) {
      view.durationMs = message.durationMs;
    }

    if (message.metadata?.uiInjected === true) {
      view.uiInjected = true;
    }

    if (message.reasoningContent) {
      view.reasoningContent = message.reasoningContent;
      view.reasoningTokens = estimateTokens(message.reasoningContent);
    }

    if (message.role === 'tool' && message.toolResult) {
      const toolName = toolCallNameById.get(message.toolResult.toolCallId);
      if (toolName) {
        view.toolName = toolName;
      }
    }

    if (message.toolCalls && message.toolCalls.length > 0) {
      view.toolCallNames = message.toolCalls.map((toolCall) => toolCall.name);
    }

    return view;
  });

  const toolsTokenEstimate = estimateTokens(
    Serializer.stringify(request.tools ?? [])
  );
  tokensByStage['stable-prefix'] += toolsTokenEstimate;

  const toolNames = (request.tools ?? []).map((tool) => tool.name);
  const toolDefinitions = (request.tools ?? []).map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));

  const totalTokens =
    tokensByStage['stable-prefix'] +
    tokensByStage['session-state'] +
    tokensByStage.conversation;

  return {
    round,
    model: request.model,
    messages,
    toolNames,
    toolDefinitions,
    toolsTokenEstimate,
    totalTokens,
    tokensByStage,
    capturedAt: Date.now(),
  };
}

function accumulateStats(
  accumulated: ICacheStatistics | undefined,
  next: ICacheStatistics
): ICacheStatistics {
  const promptCacheHitTokens = mergeOptionalTokenCount(
    accumulated?.promptCacheHitTokens,
    next.promptCacheHitTokens
  );
  const promptCacheMissTokens = mergeOptionalTokenCount(
    accumulated?.promptCacheMissTokens,
    next.promptCacheMissTokens
  );

  const merged = {
    cacheCreationTokens: (accumulated?.cacheCreationTokens ?? 0) + next.cacheCreationTokens,
    cacheReadTokens: (accumulated?.cacheReadTokens ?? 0) + next.cacheReadTokens,
    newInputTokens: (accumulated?.newInputTokens ?? 0) + next.newInputTokens,
    outputTokens: (accumulated?.outputTokens ?? 0) + next.outputTokens,
    cacheHitRate: 0,
  };
  const totalInput =
    merged.cacheCreationTokens + merged.cacheReadTokens + merged.newInputTokens;

  return {
    ...merged,
    cacheHitRate: totalInput > 0 ? merged.cacheReadTokens / totalInput : 0,
    calls: (accumulated?.calls ?? 0) + (next.calls ?? 0),
    ...(typeof promptCacheHitTokens === 'number'
      ? { promptCacheHitTokens }
      : {}),
    ...(typeof promptCacheMissTokens === 'number'
      ? { promptCacheMissTokens }
      : {}),
  };
}

/**
 * 由统一参数构建 thinking 字段（主代理与子代理共用）：
 * - thinkingEnabled 缺省视为开启；显式 false 时，DeepSeek 必须发
 *   {type:'disabled'}。Responses 也保留显式关闭，由适配器按模型转换；
 *   OpenAI Chat Completions 与 Claude 格式继续省略。
 * - reasoningEffort 任意非空字符串透传（OpenAI 兼容生态取值各异）。
 * - budgetTokens 仅 Claude 格式使用，provider 侧按 API 硬约束钳制。
 * - thinkingPayload 决定请求体带 thinking / reasoning / 两者；缺省 DeepSeek
 *   用 thinking，其余用 reasoning。
 */
export function buildThinking(
  params: Record<string, unknown>,
  providerName: 'deepseek' | 'openai' | 'claude' | 'response',
): IChatThinking | undefined {
  const enabled = params.thinkingEnabled !== false;
  if (!enabled) {
    return providerName === 'deepseek' || providerName === 'response'
      ? { type: 'disabled' }
      : undefined;
  }
  const reasoningEffort =
    typeof params.reasoningEffort === 'string' && params.reasoningEffort.trim()
      ? params.reasoningEffort.trim()
      : undefined;
  const budgetTokens =
    typeof params.thinkingBudgetTokens === 'number' && Number.isFinite(params.thinkingBudgetTokens)
      ? Math.floor(params.thinkingBudgetTokens)
      : undefined;
  const payload = resolveThinkingPayloadParam(params.thinkingPayload, providerName);
  if (!reasoningEffort && !budgetTokens) {
    return { type: 'enabled', payload };
  }
  return {
    type: 'enabled',
    payload,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(budgetTokens ? { budgetTokens } : {}),
  };
}

function resolveThinkingPayloadParam(
  raw: unknown,
  providerName: 'deepseek' | 'openai' | 'claude' | 'response',
): ThinkingPayload {
  if (raw === 'reasoning' || raw === 'thinking' || raw === 'both') {
    return raw;
  }
  return providerName === 'deepseek' ? 'thinking' : 'reasoning';
}

function isImageError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const error = err as Record<string, unknown>;
  if (error.status !== 400 && error.status !== '400') return false;
  const msg = typeof error.message === 'string' ? error.message : '';
  return /image|dimension|pixel|multimodal|vision|expected a string|content is an array|array of content parts|image_url/i.test(
    msg
  );
}

/**
 * PR3：provider 上下文溢出检测。确定性错误（流层已不重试），特征为
 * `retriable === false` 且错误文本携带 context 超限签名。用鸭子类型检测
 * （core 不依赖 api 包），仅凭 message/retriable 两个公开字段。
 *
 * 各上游的真实文案：
 * - OpenAI/DeepSeek：context_length_exceeded、maximum context length、
 *   request_too_large
 * - Anthropic：`prompt is too long: N tokens > M maximum`（400）
 * - 通用/中转：context window、"too long ... maximum"
 */
function isProviderContextOverflowError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const error = err as Record<string, unknown>;
  if (error.retriable === true) return false;
  const msg = typeof error.message === 'string' ? error.message : '';
  return /context_length_exceeded|request_too_large|maximum context|context window|prompt is too long|too long.*maximum|超出.*上下文|上下文.*超/i.test(
    msg
  );
}

export interface IRequestBuilder {
  build(opts: {
    prefix: IImmutablePrefix;
    appendLog: IAppendOnlyLog;
    model: string;
    provider: 'deepseek' | 'openai' | 'claude' | 'response';
    thinking?: IChatThinking;
    temperature?: number;
    topP?: number;
    maxTokens?: number;
    tools?: IToolDefinition[];
    answerOnly?: boolean;
    /** 仅影响本次请求的临时尾部消息（不落日志）：用于 max_tokens 截断后的自动续写。 */
    suffixMessages?: IMessage[];
  }): IChatRequest;
  syncAfterPop?(appendLog: IAppendOnlyLog): void;
  resetLogTracking?(): void;
}

export interface ICacheValidator {
  validate(
    request: IChatRequest,
    response: IChatResponse,
    localPrefixHash: string,
    localLogHash: string
  ): ICacheValidation;
}

/**
 * Mid-loop context compaction (OpenCode-style "Context Epoch").
 *
 * Before each tool-loop round the Agent estimates the context size; when it
 * exceeds `maxContextTokens` the `handler` compacts the current history into a
 * checkpoint summary + retained tail, and the Agent replaces its log (a new
 * epoch) and continues. This bounds context within a single agent pass without
 * mutating the prefix on every round (which would break the prompt cache).
 */
export interface ContextCompactionConfig {
  maxContextTokens: number;
  handler: (
    messages: IMessage[],
    /** 压缩触发来源（token-limit / manual / provider-overflow）。 */
    trigger?: CompactionTrigger,
    /** Non-log cost covers the stable prompt, tools, pending suffix and output reserve. */
    turn?: { signal: AbortSignal; userMessageId: string; reservedTokens?: number }
  ) => Promise<{ messages: IMessage[]; cacheStats?: ICacheStatistics } | null>;
}

export interface AgentOptions {
  session: Session;
  provider: ILLMProvider;
  providerName: 'deepseek' | 'openai' | 'claude' | 'response';
  requestBuilder: IRequestBuilder;
  cacheValidator: ICacheValidator;
  maxToolRounds?: number;
  toolTimeouts?: Record<string, number>;
  toolOutputTruncation?: ToolOutputTruncationOptions;
  toolContextConfig?: ToolContextConfig;
  contextCompaction?: ContextCompactionConfig;
  /** Defaults to both the snapshot and JSON debug text. Snapshot-only events have empty content. */
  requestContext?: 'debug' | 'snapshot' | 'off';
  /** 空完成退避重试的延迟表（毫秒）。缺省使用 EMPTY_COMPLETION_RETRY_DELAYS_MS；
   *  测试可注入 0 跳过等待。 */
  emptyCompletionRetryDelaysMs?: readonly number[];
}

export const DEFAULT_AGENT_MAX_TOOL_ROUNDS = 500;

/**
 * C：mid-loop 压缩熔断阈值。压缩很贵（可能再花一次 LLM 调用），而历史上出现过
 * 「压缩成功 → 下一轮仍然超限 → 再压缩」的死循环（估算把不再上线的图片 base64
 * 计入时必然发生：压缩看不见那部分，永远缩不到预算以下；实测 2.7 小时里毁了 31
 * 个上下文纪元，每次都把计划打断）。任一信号命中即本回合停止压缩：
 *  - 单次 chat() 的压缩尝试次数上限；
 *  - 连续 N 次压缩后 wire 体量降幅不足（无效缩容）。
 */
export const MAX_COMPACTIONS_PER_CHAT = 6;
export const MAX_INEFFECTIVE_COMPACTIONS = 2;
/** 压缩后仍 ≥ 压缩前 × 该比例即视为「无效缩容」。 */
export const EFFECTIVE_SHRINK_RATIO = 0.9;

function normalizeMaxToolRounds(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_AGENT_MAX_TOOL_ROUNDS;
  }

  return Math.max(1, Math.floor(value));
}

function safeStringifyOutput(value: unknown): string {
  if (typeof value === 'string') return redactTranscriptOutputString(value);
  try {
    // Avoid serializing and parsing multi-megabyte image payloads only to discard them.
    if (value && typeof value === 'object' && '__images' in value) {
      return JSON.stringify(redactImagePayloadsForTranscript(value)) ?? '{}';
    }
    return redactTranscriptOutputString(JSON.stringify(value) ?? '{}');
  } catch {
    return String(value);
  }
}

export class Agent {
  private session: Session;
  private provider: ILLMProvider;
  private providerName: 'deepseek' | 'openai' | 'claude' | 'response';
  private requestBuilder: IRequestBuilder;
  private cacheValidator: ICacheValidator;
  private maxToolRounds: number;
  private readonly allowedToolNames: ReadonlySet<string>;
  private toolTimeouts: Record<string, number>;
  private toolOutputTruncation?: ToolOutputTruncationOptions;
  private toolContextConfig?: ToolContextConfig;
  private readonly requestContext: AgentOptions['requestContext'];
  private contextCompaction?: ContextCompactionConfig;
  private emptyCompletionRetryDelaysMs: readonly number[];
  private abortController: AbortController | null = null;
  private cachedPrefixTokens?: number;
  private lastCompactionRound = -Infinity;
  /** 上一次压缩尝试是否失败（handler 返回 null）：失败后冷却一轮再重试，
   *  避免每轮都空试昂贵的压缩 handler。成功压缩会清除该标志——压缩成功后
   *  日志已低于预算，再次超限属于正常需求，绝不因冷却把超预算请求放行。 */
  private lastCompactionFailed = false;
  /** PR3：provider 上下文溢出的 emergency-compact 至多一次（溢出重试 ≤1）。 */
  private overflowCompactionAttempted = false;
  /** C：本回合压缩尝试次数 / 连续无效缩容次数 / 熔断已上报（每次 chat() 重置）。 */
  private compactionsThisChat = 0;
  private ineffectiveCompactions = 0;
  private compactionBlockedReported = false;
  /** PR2：provider 实测的**入站总量**（usage.input_tokens + cache read +
   *  cache creation——各家 provider 的 input_tokens 都只报未命中缓存的新输入，
   *  直接当总量会低估一个数量级）与测量时的 log 长度。log 只在其后追加时用于
   *  「实测 + 增量」对账；replaceLog / 截断后失效。 */
  private lastProviderUsage: {
    measuredTotalTokens: number;
    logLength: number;
    logHash: string;
    wireBytes: number;
    imageTokens: number;
  } | null = null;

  constructor(opts: AgentOptions) {
    this.session = opts.session;
    this.allowedToolNames = new Set(opts.session.prefix.getToolDefinitions().map((tool) => tool.name));
    this.provider = opts.provider;
    this.providerName = opts.providerName;
    this.requestBuilder = opts.requestBuilder;
    this.cacheValidator = opts.cacheValidator;
    this.maxToolRounds = normalizeMaxToolRounds(opts.maxToolRounds);
    this.toolTimeouts = opts.toolTimeouts ?? {};
    this.toolOutputTruncation = opts.toolOutputTruncation;
    this.toolContextConfig = opts.toolContextConfig;
    this.contextCompaction = opts.contextCompaction;
    this.requestContext = opts.requestContext ?? 'debug';
    this.emptyCompletionRetryDelaysMs =
      opts.emptyCompletionRetryDelaysMs ?? EMPTY_COMPLETION_RETRY_DELAYS_MS;
  }

  getSession(): Session {
    return this.session;
  }

  /**
   * 剥离工具结果里的 UI 侧信道（子代理调用记录等），避免进入 log。
   */
  private consumeToolResultSideChannels(result: unknown): {
    contextResult: unknown;
    subagentToolInvocations?: ISubagentToolInvocation[];
  } {
    if (!result || typeof result !== 'object' || !('__subagentToolInvocations' in result)) {
      return { contextResult: result };
    }
    const { __subagentToolInvocations, ...contextResult } = result;
    return { contextResult, subagentToolInvocations: __subagentToolInvocations as ISubagentToolInvocation[] };
  }

  cancel(): void {
    this.abortController?.abort();
  }

  destroy(): void {
    this.cancel();
  }

  /**
   * Rough context size estimate (tokens) = prefix (system + tools, immutable so
   * cached once) + **上线口径**的 log 体量，用 bytes/4 heuristic + 图片 vision
   * 权重。仅用于决定何时触发 mid-loop 压缩；精度不重要，重要的是**不能把已经不
   * 会随请求发送的字节算进来**：
   *
   * log 的 totalBytes 永久包含 ①已被 stripConsumedImages 剥离的历史图片 base64
   * （一张截图就是数百 KB → /4 ≈ 十万「伪 token」）②已被 applyHistoryToolSummaries
   * 换成摘要的旧工具全文。按全量字节估算会系统性高估一个数量级，导致每轮都判定
   * 超硬预算 → 压缩风暴（而压缩计划本身看不见图片，纸面缩容通过后立刻再触发）。
   *
   */
  private estimateContextTokens(): number {
    if (this.cachedPrefixTokens === undefined) {
      this.cachedPrefixTokens = estimateTokens(
        Serializer.stringify(this.session.prefix.toJSON())
      );
    }
    return this.cachedPrefixTokens + this.logWireTokens();
  }

  /** log 的上线口径 token（无 wire 计量能力时回落全量字节）。 */
  private logWireFootprint(): LogWireFootprint {
    const footprint = this.session.logStore.getWireFootprint?.();
    if (footprint) return footprint;
    // 鸭子类型的测试 log 没有 wire 计量：只能按全量字节估，阶段全部摊进
    // retainedTail（分工不细，但总量与 decideContextBudgetAction 一致）。
    const bytes = this.session.logStore.getContentBytes();
    return {
      logBytes: bytes,
      wireBytes: bytes,
      imageTokens: 0,
      summarySavingsBytes: 0,
      offWireImageBytes: 0,
      bootstrapBytes: 0,
      checkpointBytes: 0,
      lastUserBytes: 0,
      lastUserHoldsLiveImages: false,
    };
  }

  private logWireTokens(): number {
    const footprint = this.logWireFootprint();
    return Math.ceil(footprint.wireBytes / 4) + footprint.imageTokens;
  }

  /** C：本回合是否已不应再尝试压缩（熔断）。null = 可以继续。 */
  private compactionBlockReason(): 'no-effective-shrink' | 'per-turn-limit' | null {
    if (this.ineffectiveCompactions >= MAX_INEFFECTIVE_COMPACTIONS) {
      return 'no-effective-shrink';
    }
    if (this.compactionsThisChat >= MAX_COMPACTIONS_PER_CHAT) {
      return 'per-turn-limit';
    }
    return null;
  }

  /** C：记录一次压缩的结果（前后均为 wire 口径 token），驱动熔断判定。 */
  private recordCompactionOutcome(tokensBefore: number, tokensAfter: number): void {
    this.compactionsThisChat++;
    const shrunk =
      tokensBefore <= 0 || tokensAfter < tokensBefore * EFFECTIVE_SHRINK_RATIO;
    this.ineffectiveCompactions = shrunk ? 0 : this.ineffectiveCompactions + 1;
    if (!shrunk) {
      log.warn('Compaction produced no effective shrink', {
        tokensBefore,
        tokensAfter,
        ineffectiveAttempts: this.ineffectiveCompactions,
      });
    }
  }

  /**
   * PR2：请求形态的 7 阶段 token 分解（heuristic，供 decideContextBudgetAction）。
   *
   * 阶段划分与最终请求结构对齐，全部取自 AppendOnlyLog 的 wire 计量（append 时
   * 一次算好）：
   * - stablePrefixTokens = systemPrompt + fewShots（工具 schema 单独计）；
   * - bootstrapTokens / checkpointTokens = log 中 sessionBootstrap / checkpoint
   *   消息（memory.md / skills / project-graph、压缩摘要）；
   * - currentUserInputTokens = 最后一条 user 消息（图片按 vision 权重计）；
   * - retainedTailTokens = 其余 log 内容（tool 结果 / 历史对话）；
   * - suffixTokens = 续写 suffix（本次请求临时尾部）。
   *
   * 这里刻意不再 getAllMessages()：那会对整个 log（含历史图片 base64）做一遍
   * JSON 深拷贝，每轮一次；wire 计量把同样的信息在 append 时就摊平了。
   */
  private computeBudgetBreakdown(suffixTokens: number): ContextBudgetBreakdown {
    const prefix = this.session.prefix;
    const fewShots = prefix.getFewShots();
    const stablePrefixTokens = estimateTokens(
      prefix.getSystemPrompt() +
        (fewShots.length > 0 ? Serializer.stringify({ fewShots }) : '')
    );
    const toolsTokens = estimateTokens(
      Serializer.stringify({ tools: prefix.getToolDefinitions() })
    );

    const footprint = this.logWireFootprint();
    const bootstrapTokens = Math.ceil(footprint.bootstrapBytes / 4);
    const checkpointTokens = Math.ceil(footprint.checkpointBytes / 4);
    const currentUserInputTokens =
      Math.ceil(footprint.lastUserBytes / 4) +
      (footprint.lastUserHoldsLiveImages ? footprint.imageTokens : 0);

    const totalLogTokens = Math.ceil(footprint.wireBytes / 4) + footprint.imageTokens;
    const retainedTailTokens = Math.max(
      0,
      totalLogTokens - bootstrapTokens - checkpointTokens - currentUserInputTokens
    );

    return buildContextBudgetBreakdown(
      {
        stablePrefixTokens,
        bootstrapTokens,
        toolsTokens,
        checkpointTokens,
        retainedTailTokens,
        currentUserInputTokens,
        suffixTokens,
      },
      // 输出侧预留：请求的 max_tokens 是真实会占用的窗口额度，恒传 0 会让
      // 「输入刚好、输出撑爆」的形态一路放行到 provider 侧才溢出。
      this.outputReserveTokens()
    );
  }

  /** 本次会话参数里声明的输出额度（未声明则不预留）。 */
  private outputReserveTokens(): number {
    const params = this.session.prefix.getParameters() as { maxTokens?: unknown };
    const maxTokens = typeof params.maxTokens === 'number' ? params.maxTokens : 0;
    return Math.max(0, Math.floor(maxTokens));
  }

  /** 预算触发与 provider 溢出共用同一提交路径，已取消的摘要不能覆盖现有日志。 */
  private async compactContext(
    trigger: 'token-limit' | 'provider-overflow',
    roundNumber: number,
    signal: AbortSignal,
    userMessageId: string,
    reservedTokens: number,
    onStreamEvent?: (event: IChatStreamEvent) => void
  ): ReturnType<ContextCompactionConfig['handler']> {
    if (!this.contextCompaction) return null;
    try {
      if (signal.aborted) throw new DOMException('已取消', 'AbortError');
      const tokensBefore = this.logWireTokens();
      const compacted = await this.contextCompaction.handler(
        this.session.logStore.toMessageArray(),
        trigger,
        { signal, userMessageId, reservedTokens }
      );
      if (signal.aborted) throw new DOMException('已取消', 'AbortError');
      if (!compacted || compacted.messages.length === 0) {
        this.lastCompactionFailed = true;
        this.compactionsThisChat++;
        return null;
      }
      this.lastCompactionFailed = false;
      this.session.replaceLog(compacted.messages);
      this.lastProviderUsage = null;
      this.requestBuilder.resetLogTracking?.();
      this.recordCompactionOutcome(tokensBefore, this.logWireTokens());
      if (compacted.cacheStats) {
        this.session.recordStats(compacted.cacheStats);
      }
      onStreamEvent?.({ type: 'context-compacted', round: roundNumber });
      return compacted;
    } catch (err) {
      if ((err instanceof DOMException || err instanceof Error) && err.name === 'AbortError') throw err;
      if (signal.aborted) throw new DOMException('已取消', 'AbortError');
      if (trigger !== 'provider-overflow') throw err;
      // 紧急压缩失败时保留原始 provider 错误。
      return null;
    }
  }

  /**
   * PR2：provider 实测对账——上次成功响应的**入站总量**（input + cache read +
   * cache creation）。两种有效场景：
   *  - log 与测量时完全一致（续写/空完成重试：suffix 是临时消息）→ 直接用实测；
   *  - log 只在测量之后追加（工具结果 / 图片消息，即每个工具轮的常态）→
   *    只累加文本和图片各自的净增长。上一批工具全文可能已经变为摘要，
   *    上一轮的图片也已被消费。估算的缩减不倒扣 provider 实报量。
   *  log 变短（replaceLog / truncateTo / pop）时实测作废，回落 heuristic。
   */
  private currentProviderMeasuredTokens(): number | undefined {
    const usage = this.lastProviderUsage;
    if (!usage) return undefined;
    const logLength = this.session.logStore.length();
    // 会话恢复或 Worker 裁剪后重新追加，长度可能相同但前缀已变。
    if (logLength < usage.logLength ||
        this.session.logStore.computeHashUpTo(usage.logLength) !== usage.logHash) return undefined;
    if (logLength === usage.logLength) return usage.measuredTotalTokens;
    const current = this.logWireFootprint();
    return (
      usage.measuredTotalTokens +
      Math.ceil(Math.max(0, current.wireBytes - usage.wireBytes) / 4) +
      Math.max(0, current.imageTokens - usage.imageTokens)
    );
  }

  /** 可被取消的等待：空完成退避重试使用。取消立即抛 AbortError。 */
  private async sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new DOMException('已取消', 'AbortError');
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(new DOMException('已取消', 'AbortError'));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async chat(
    userInput: string,
    onStreamEvent?: (event: IChatStreamEvent) => void,
    images?: IImageContent[],
    signal?: AbortSignal,
    /** PR1：主线程生成的 canonical user 消息 ID（ADR-009 前置）。 */
    userMessageId?: string
  ): Promise<IAgentResponse> {
    const controller = new AbortController();
    this.abortController = controller;
    const onExternalAbort = (): void => {
      controller.abort(signal?.reason);
    };
    if (signal) {
      if (signal.aborted) {
        controller.abort(signal.reason);
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    const effectiveSignal = controller.signal;
    const userMsg = MessageFactory.user(userInput, images, userMessageId);

    let finalContent = '';
    let finalReasoningContent: string | undefined;
    let finalToolCalls: IToolCall[] | undefined;
    let aggregatedStats: ICacheStatistics | undefined;
    let usagePending = false;
    const usageSnapshot = () => {
      usagePending = false;
      return aggregatedStats;
    };
    let question: QuestionData | undefined;

    try {
      // 注意：append/validate 等状态变更必须在 try 内——它们抛错时
      // finally 才能复位 scratch 与 abortController（旧实现把它们放在
      // try 之前，抛错会跳过复位，与 finally 的注释自相矛盾）。
      await this.session.logStore.append(userMsg);

      this.session.scratch.reset();
      this.session.scratch.markRoundStart();
      // round 每次 chat() 从 0 重新计数，压缩冷却也必须随之重置：否则上一次
      // chat 在 round N 压缩过，本次 chat 前 N+2 轮即使超预算也无法压缩。
      this.lastCompactionRound = -Infinity;
      this.lastCompactionFailed = false;
      this.overflowCompactionAttempted = false;
      this.compactionsThisChat = 0;
      this.ineffectiveCompactions = 0;
      this.compactionBlockedReported = false;

      this.session.partition.validate();

    const guard = new ToolLoopGuard();
    let toolRounds = 0;
    let stopReason: 'repetition' | 'limit' | undefined;
    roundLoop: for (let round = 0; ; round++) {
      if (effectiveSignal?.aborted) {
        break;
      }

      const roundNumber = round + 1;
      if (round > 0) {
        onStreamEvent?.({
          type: 'assistant-round-start',
          round: roundNumber,
        });
      }

      // Mid-loop context budget decision (round-start check, v4 单层触发)：
      // 7 阶段 token 分解 → decideContextBudgetAction，动作在发请求前执行。
      // 单个不可再拆的工具组可能仍超估算值，此时以 provider 是否接受为准。
      //  - none：放行；
      //  - compact / emergency-compact：走压缩 handler 换 epoch；
      //  - reject-request：紧急压缩已尝试仍超限 → 抛结构化错误终止回合。
      // 只有压缩失败（handler 返回 null）后才冷却一轮再重试。
      let reservedTokens = 0;
      if (this.contextCompaction) {
        const breakdown = this.computeBudgetBreakdown(0);
        reservedTokens = breakdown.stablePrefixTokens + breakdown.toolsTokens + breakdown.outputReserveTokens;
        const decision = decideContextBudgetAction({
          breakdown,
          hardBudgetTokens: this.contextCompaction.maxContextTokens,
          // PR2：provider 实测对账——log 未回退时覆盖 heuristic（实测 + 追加
          // 增量的 wire 口径）。
          providerMeasuredTotalTokens: this.currentProviderMeasuredTokens(),
          estimateSource: 'heuristic',
        });

        if (decision.action === 'reject-request') {
          throw new ContextBudgetRejectedError(
            decision.overHardBy,
            decision.estimateSource
          );
        }

        if (decision.action === 'compact' || decision.action === 'emergency-compact') {
          const blockedReason = this.compactionBlockReason();
          if (blockedReason) {
            // 熔断：本回合不再尝试压缩（见 compactionBlockReason）。请求照发，
            // 真超限由 provider overflow 的 emergency 路径与 reject-request 兜底。
            if (!this.compactionBlockedReported) {
              this.compactionBlockedReported = true;
              log.warn('Mid-loop compaction circuit opened; skipping further compaction this turn', {
                reason: blockedReason,
                attempts: this.compactionsThisChat,
                ineffectiveAttempts: this.ineffectiveCompactions,
                estimatedTokens: this.logWireTokens(),
                hardBudgetTokens: this.contextCompaction.maxContextTokens,
              });
              onStreamEvent?.({
                type: 'context-compaction-blocked',
                round: roundNumber,
                reason: blockedReason,
                attempts: this.compactionsThisChat,
                estimatedTokens: this.logWireTokens(),
              });
            }
          } else if (!(this.lastCompactionFailed && round === this.lastCompactionRound + 1)) {
            const compacted = await this.compactContext(
              'token-limit', roundNumber, effectiveSignal, userMsg.id, reservedTokens, onStreamEvent
            );
            this.lastCompactionRound = round;
            if (compacted?.cacheStats) {
              aggregatedStats = accumulateStats(aggregatedStats, compacted.cacheStats);
            }
          }
        }
      }

      const params = this.session.prefix.getParameters();
      const baseThinking = buildThinking(
        params as Record<string, unknown>,
        this.providerName,
      );

      // ── 回合完成质量守卫 ──────────────────────────────────────────────
      // 目标：只要 LLM 还能连上，回合就必须产出有效结果，绝不静默结束。
      //  - finish_reason='length'（max_tokens 耗尽，常见于思考过长）：片段不
      //    落日志，内存合并后关闭 thinking，用临时 suffix（部分输出 + 续写
      //    指令）从截断处续写，直到某段正常结束再整体落日志。
      //  - 空完成（无内容/无工具调用）：退避重试，连续多次后关闭 thinking
      //    再试。仅有思考的响应同样是空完成——正常结束必然携带回复文本或
      //    工具调用；实测模型会把历史中的 reasoning 占位符鹦鹉学舌成唯一
      //    输出（"Called X to proceed."），若因思考非空放行，回合会静默终止。
      let continuationAttempt = 0;
      let emptyAttempt = 0;
      let retryWithoutImages = false;
      let mergedContent = '';
      let mergedReasoning = '';
      let roundThinking = baseThinking;
      let outputTruncation: Extract<IChatStreamEvent, { type: 'assistant-round-complete' }>['outputTruncation'];
      const thinkingDisabled = buildThinking({ thinkingEnabled: false }, this.providerName);
      let request!: IChatRequest;
      let assistant!: IChatResponse['choices'][number]['message'];
      // 本轮 LLM 实际生成耗时：只累计 provider 请求本身的墙钟（含续写重试的
      // 额外请求），不含空完成退避等待——那是等待而非生成。
      let roundModelMs = 0;

      for (;;) {
        if (effectiveSignal?.aborted) {
          break roundLoop;
        }

        // 续写尾部：已合并的部分输出（assistant）+ 续写指令（user）。仅存在于
        // 本次请求，不写入日志；reasoning 不回填（续写已关 thinking，且截断的
        // 思考对续写无价值，回填还可能触发 round-trip 校验问题）。
        const suffixMessages: IMessage[] =
          continuationAttempt > 0
            ? [
                {
                  id: `continuation-partial-r${roundNumber}-${continuationAttempt}`,
                  role: 'assistant',
                  content: mergedContent,
                  timestamp: Date.now(),
                },
                {
                  id: `continuation-nudge-r${roundNumber}-${continuationAttempt}`,
                  role: 'user',
                  content: CONTINUATION_NUDGE,
                  timestamp: Date.now(),
                },
              ]
            : [];
        if (stopReason) {
          const reason = stopReason === 'limit' ? '已达工具轮数上限' : '工具重复返回相同结果';
          suffixMessages.unshift(MessageFactory.user(
            `${reason}。工具现已关闭。请用用户的语言直接回答原始问题，综合已有资料给出结论，说明缺失的证据和未完成的工作。不要编造或再次请求工具。`
          ));
        }

        const requestLogLength = this.session.logStore.length();
        const measuredLog = this.contextCompaction && !suffixMessages?.length
          ? this.logWireFootprint() : undefined;
        request = this.requestBuilder.build({
          prefix: this.session.prefix,
          appendLog: this.session.logStore,
          model: this.session.prefix.getModelName(),
          provider: this.providerName,
          thinking: roundThinking,
          temperature: params.temperature,
          topP: params.topP,
          maxTokens: params.maxTokens,
          tools: [...this.session.prefix.getToolDefinitions()],
          answerOnly: !!stopReason,
          suffixMessages: suffixMessages.length ? suffixMessages : undefined,
        });
        // Let RequestBuilder check the previous prefix before extending the
        // cached chain to this request. Computing the full hash first discards it.
        const requestLogHash = this.session.logStore.computeHash();
        if (retryWithoutImages) {
          request = {
            ...request,
            messages: request.messages.map(message =>
              message.role === 'user' && message.images?.length ? { ...message, images: undefined } : message),
          };
        }

        if (this.requestContext !== 'off') {
          onStreamEvent?.({
            type: 'request-context',
            round: roundNumber,
            content: this.requestContext === 'debug' ? buildRequestContextDebugText(request, roundNumber) : '',
            snapshot: buildContextSnapshot(request, roundNumber),
          });
        }

        let response: IChatResponse;
        const requestStartedAt = Date.now();
        try {
          response =
            onStreamEvent && this.provider.streamChat
              ? await this.provider.streamChat(request, onStreamEvent, effectiveSignal)
              : await this.provider.chat(request, effectiveSignal);
          // PR2：provider 实测记录（**入站总量** = input_tokens + cache read +
          // cache creation；各家 provider 的 input_tokens 只报未命中缓存的新输入）
          // + 测量时 log 长度，供后续请求对账覆盖 heuristic 估算。
          const usage = response.usage;
          const measuredInput = (usage?.input_tokens ?? 0) +
            (usage?.cache_read_input_tokens ?? 0) +
            (usage?.cache_creation_input_tokens ?? 0);
          // 部分中转在没有 usage 时返回全 0。续写的临时消息也不属于 log。
          if (measuredLog && Number.isFinite(measuredInput) && measuredInput > 0) {
            this.lastProviderUsage = {
              measuredTotalTokens: measuredInput,
              logLength: requestLogLength,
              logHash: requestLogHash,
              wireBytes: measuredLog.wireBytes,
              imageTokens: retryWithoutImages ? 0 : measuredLog.imageTokens,
            };
          }
        } catch (err) {
          // PR3：provider 上下文溢出 → emergency-compact 后重试一次。
          // 与流层重连（overloaded/rate_limit 无限重连）完全正交：溢出是
          // 确定性错误（流层不重试），这里在 request boundary 恢复。
          if (
            this.contextCompaction &&
            !this.overflowCompactionAttempted &&
            isProviderContextOverflowError(err)
          ) {
            this.overflowCompactionAttempted = true;
            const suffixTokens = suffixMessages.length ? estimateTokens(Serializer.stringify(suffixMessages)) : 0;
            const recovered = await this.compactContext(
              'provider-overflow', roundNumber, effectiveSignal, userMsg.id, reservedTokens + suffixTokens, onStreamEvent
            );
            if (recovered) {
              if (recovered.cacheStats) {
                aggregatedStats = accumulateStats(aggregatedStats, recovered.cacheStats);
              }
              // 压缩只替换历史。留在本轮重建请求，保留续写片段、重试上限和图片降级状态。
              continue;
            }
          }
          // PR2：emergency-compact 已尝试仍溢出 → 结构化 reject-request 错误
          // （替代 raw provider error 上抛，供主线程给用户可读提示）。
          if (
            this.overflowCompactionAttempted &&
            isProviderContextOverflowError(err)
          ) {
            const breakdown = this.computeBudgetBreakdown(
              suffixMessages.length ? estimateTokens(Serializer.stringify(suffixMessages)) : 0
            );
            const decision = decideContextBudgetAction({
              breakdown,
              hardBudgetTokens: this.contextCompaction?.maxContextTokens ?? 0,
              providerOverflowDetected: true,
              emergencyAlreadyAttempted: true,
              estimateSource: 'heuristic',
            });
            throw new ContextBudgetRejectedError(
              decision.overHardBy,
              decision.estimateSource
            );
          }
          if (isImageError(err) && !retryWithoutImages) {
            // 只在本轮确实发送了图片时降级一次。保留历史附件、原始日志和续写进度。
            const imageIndex = findLastUnconsumedImageIndex(request.messages);
            if (!request.messages[imageIndex]?.images?.some(image => image.data)) throw err;
            retryWithoutImages = true;
            onStreamEvent?.({
              type: 'tool-call-end',
              toolCallId: '',
              toolName: 'multimodal',
              success: false,
              error: `Image rejected: ${(err as Error).message}`,
              output: '',
            });
            continue;
          }
          throw err;
        }
        roundModelMs += Date.now() - requestStartedAt;

        const validation = this.cacheValidator.validate(
          request,
          response,
          this.session.prefix.computeHash(),
          this.session.logStore.computeHash()
        );

        const stats: ICacheStatistics = {
          cacheCreationTokens: validation.cacheCreationTokens,
          cacheReadTokens: validation.cacheReadTokens,
          newInputTokens: validation.newInputTokens,
          outputTokens: validation.outputTokens,
          cacheHitRate: validation.cacheHitRate,
          promptCacheHitTokens: validation.promptCacheHitTokens,
          promptCacheMissTokens: validation.promptCacheMissTokens,
          calls: 1,
        };
        this.session.recordStats(stats);
        aggregatedStats = accumulateStats(aggregatedStats, stats);
        usagePending = true;

        const choice = response.choices[0];
        if (!choice) throw new Error('No choices in response');
        const segment = choice.message;

        // A provider may ignore the missing tool definitions. Never dispatch
        // another call or start the normal empty-response backoff at this point.
        if (stopReason && choice.finishReason !== 'length') {
          assistant = { ...segment, toolCalls: undefined };
          break;
        }

        if (choice.finishReason === 'length') {
          // 输出预算耗尽（思考 token 通常计入 max_tokens）：此段的 toolCalls
          // JSON 大概率被截断，绝不能执行；合并已输出内容，关 thinking 续写。
          mergedContent += segment.content ?? '';
          if (segment.reasoningContent) {
            mergedReasoning += segment.reasoningContent;
          }
          continuationAttempt += 1;
          if (continuationAttempt > MAX_CONTINUATIONS_PER_ROUND) {
            outputTruncation = {
              ...(choice.outputTruncation ?? { reason: choice.finishReason, maxOutputTokens: request.maxTokens }),
              continuations: continuationAttempt - 1,
            };
            log.warn('Max continuations reached; ending round with merged partial content', {
              round: roundNumber,
              ...outputTruncation,
            });
            assistant = { ...segment, content: '', toolCalls: undefined, reasoningContent: undefined };
            break;
          }
          onStreamEvent?.({
            type: 'round-retry',
            reason: 'length-continue',
            attempt: continuationAttempt,
            cumulativeCacheStats: usageSnapshot(),
          });
          log.warn('Output truncated by max_tokens; continuing without thinking', {
            round: roundNumber,
            attempt: continuationAttempt,
          });
          roundThinking = thinkingDisabled;
          continue;
        }

        // 空完成 = 无内容且无工具调用。reasoningContent 不参与判定：仅有
        // 思考的响应没有任何可执行载荷，与空响应等价（见守卫头部注释）。
        const isEmptyCompletion =
          !segment.content?.trim() &&
          (!segment.toolCalls || segment.toolCalls.length === 0);
        if (isEmptyCompletion) {
          emptyAttempt += 1;
          if (emptyAttempt > MAX_EMPTY_COMPLETION_RETRIES_PER_ROUND) {
            // 安全阀（与 length 截断的 MAX_CONTINUATIONS_PER_ROUND 对齐）：
            // 持续空完成说明 provider/模型配置异常，抛错终止而不是无限重试。
            log.error('Empty completion retry limit exceeded; aborting round', {
              round: roundNumber,
              attempts: emptyAttempt,
            });
            throw new Error(
              `模型连续 ${emptyAttempt} 次返回空完成，回合终止（请检查模型配置或中转服务是否正常）`
            );
          }
          onStreamEvent?.({
            type: 'round-retry', reason: 'empty', attempt: emptyAttempt,
            cumulativeCacheStats: usageSnapshot(),
          });
          if (emptyAttempt >= EMPTY_COMPLETION_DISABLE_THINKING_AFTER) {
            roundThinking = thinkingDisabled;
          }
          const delays = this.emptyCompletionRetryDelaysMs;
          const delayMs = delays[Math.min(emptyAttempt, delays.length) - 1] ?? 30_000;
          log.warn('Empty completion; retrying round after backoff', {
            round: roundNumber,
            attempt: emptyAttempt,
            delayMs,
          });
          await this.sleepAbortable(delayMs, effectiveSignal);
          continue;
        }

        // Validate before appending the assistant row or dispatching any tool.
        const calls = segment.toolCalls && uniqueToolCalls(segment.toolCalls, 'response');
        assistant = calls === segment.toolCalls ? segment : { ...segment, toolCalls: calls };
        break;
      }

      // 合并续写片段后整体落日志（日志中每回合仍只有一条 assistant 消息）。
      let roundContent = mergedContent + (assistant.content ?? '');
      if (stopReason && !roundContent.trim()) {
        const cause = stopReason === 'limit' ? `已达到 ${toolRounds} 轮工具调用上限` : '检测到重复工具调用';
        roundContent = `${cause}，已停止调用工具。模型未返回总结，任务尚未完成。`;
      }
      const roundReasoning = mergedReasoning
        ? mergedReasoning + (assistant.reasoningContent ?? '')
        : assistant.reasoningContent;

      const assistantMsg = MessageFactory.assistant(
        roundContent,
        assistant.toolCalls,
        roundReasoning,
        roundModelMs
      );
      await this.session.logStore.append(assistantMsg);

      const hasToolCalls = Boolean(assistant.toolCalls?.length);
      onStreamEvent?.({
        type: 'assistant-round-complete',
        round: roundNumber,
        cumulativeCacheStats: usageSnapshot(),
        content: roundContent,
        reasoningContent: roundReasoning,
        hasToolCalls,
        ...(outputTruncation ? { outputTruncation } : {}),
        ...(roundModelMs > 0 ? { durationMs: Math.round(roundModelMs) } : {}),
      });

      finalContent = roundContent;
      finalReasoningContent = roundReasoning;
      finalToolCalls = assistant.toolCalls;

      if (!assistant.toolCalls || assistant.toolCalls.length === 0) {
        // 回合自然收尾。清单同步完全交给模型自己（回合末 running 残留由
        // convergeUnconfirmedRunningTasks 兜底回 pending），不再注入提醒
        // 续跑——nudge 是"额外 todo 调用"的制造机，与回合级创建闸门相抵。
        break;
      }

      // An observer can disconnect after a successful write. Stop any
      // further work, pair all remaining tool IDs, then surface its error.
      let listenerFailure: { cause: unknown } | undefined;
      const postToolEvent = (event: IChatStreamEvent) => {
        if (listenerFailure) return;
        try {
          onStreamEvent?.(event);
        } catch (cause) {
          listenerFailure = { cause };
          controller.abort();
        }
      };

      const toolImages: IImageContent[] = [];
      const imageSources: string[] = [];
      question = await runToolBatch({
        calls: assistant.toolCalls,
        controller,
        start: (call) => postToolEvent({
          type: 'tool-call-start', toolCallId: call.id, toolName: call.name, arguments: call.arguments,
        }),
        execute: (call) => this.executeToolCall(call, effectiveSignal, () => {
          // A cancelled worker can acknowledge before the task has a terminal event.
          // Carry the parent's cumulative total alongside the runtime's child snapshot.
          if (aggregatedStats && !effectiveSignal.aborted) {
            postToolEvent({ type: 'request-usage', cumulativeCacheStats: aggregatedStats });
          }
        }),
        commit: async (record) => {
          const { call, result, success, errorMessage, toolDurationMs } = record;
          const consumed = this.consumeToolResultSideChannels(result);
          const contextResult = consumed.contextResult;
          const subagentToolInvocations = consumed.subagentToolInvocations;
          // A fresh spill path is not progress, and an identical preview can
          // hide changed output. Compare the original deterministic text once.
          const original = stringifyToolResult(contextResult);
          await guard.record(call, original, success, effectiveSignal);
          const toolMsg = await this.buildToolMessage(record, contextResult, original, effectiveSignal);
          await this.session.logStore.append(toolMsg);
          if (onStreamEvent && !listenerFailure) postToolEvent({
            type: 'tool-call-end',
            toolCallId: call.id,
            toolName: call.name,
            success,
            error: errorMessage,
            // 转录投影只留图片引用（data 置空）：事件输出会进 UI store 并被
            // 持久化，base64 曾把兼容快照撑爆 20MB 上限（保存失败根因）。
            output: safeStringifyOutput(contextResult),
            // 未执行的工具没有 start 事件，重建日志仍需要原始参数。
            ...(record.skipped ? { arguments: call.arguments } : {}),
            contextContent: toolMsg.content,
            contextSummary:
              typeof toolMsg.metadata?.[TOOL_SUMMARY_METADATA_KEY] === 'string'
                ? (toolMsg.metadata[TOOL_SUMMARY_METADATA_KEY] as string)
                : undefined,
            ...(subagentToolInvocations ? { subagentToolInvocations } : {}),
            ...(toolDurationMs !== undefined ? { durationMs: toolDurationMs } : {}),
          });

          if (result && typeof result === 'object' && '__images' in result) {
            const images = result.__images;
            if (Array.isArray(images) && images.length > 0) {
              toolImages.push(...images);
              imageSources.push(call.name);
            }
          }
        },
      });

      // Keep the assistant's tool results contiguous before appending any
      // user image message, including on cancellation or a question.
      // stripConsumedImages 只保留最后一条图片消息，整批图片需按调用顺序合并。
      if (toolImages.length) {
        await this.session.logStore.append({
          ...MessageFactory.user(`[Image from tool ${imageSources.join(', ')}]`, toolImages),
          metadata: { toolImage: true },
        });
      }

      if (listenerFailure) throw listenerFailure.cause;
      if (question || effectiveSignal.aborted) {
        break;
      }
      toolRounds++;
      if (toolRounds >= this.maxToolRounds) stopReason = 'limit';
      else if (guard.endRound()) stopReason = 'repetition';
      if (stopReason) {
        onStreamEvent?.({ type: 'tool-rounds-stopped', reason: stopReason, rounds: toolRounds });
      }
    }
    } catch (error) {
      // The provider returned a metered response but validation or logging
      // failed before a retry/completion event could carry its usage.
      if (usagePending && aggregatedStats) {
        try {
          onStreamEvent?.({ type: 'request-usage', cumulativeCacheStats: aggregatedStats });
        } catch {
          // Keep the original failure if the stream consumer also disconnected.
        }
      }
      throw error;
    } finally {
      if (signal) {
        signal.removeEventListener('abort', onExternalAbort);
      }
      // 错误路径同样要复位：旧实现抛错时跳过这两步，后续 cancel() 会 abort
      // 一个陈旧的 controller，scratch 也会一直停在「回合进行中」。
      this.session.scratch.markRoundEnd();
      this.abortController = null;
    }

    return {
      role: 'assistant',
      content: finalContent,
      reasoningContent: finalReasoningContent,
      toolCalls: finalToolCalls,
      cacheStats: aggregatedStats,
      question,
    };
  }

  private async executeToolCall(
    call: IToolCall, effectiveSignal: AbortSignal, notifyUsage: () => void,
  ): Promise<ToolCallRecord> {
    // 注册表还包含内部处理器及子代理白名单之外的工具。仅允许模型直接
    // 调用已声明的工具，工具内部仍可通过注册表分发到细粒度实现。
    if (!this.allowedToolNames.has(call.name)) {
      const errorMessage = `当前会话未开放工具 ${call.name}，请使用工具列表中已声明的工具。`;
      return { call, result: { error: errorMessage }, success: false, errorMessage };
    }
    if (call.arguments._parseError) {
      const parseErrorMessage = `工具参数 JSON 解析失败: ${call.arguments.error}. 原始参数(前500字符): ${call.arguments._raw}`;
      log.error(`Tool argument parse failed: ${call.name}`, { error: parseErrorMessage });
      return { call, result: { error: parseErrorMessage }, success: false, errorMessage: parseErrorMessage };
    }
    // 每个工具调用独立 AbortController：主会话取消或工具超时都会
    // abort 它，并通过 ToolExecutionContext.signal 下发给工具实现
    // （bash 杀进程、task 取消子代理等）。旧实现 withTimeout 只抛弃
    // promise，工具继续在后台跑完并滞后落地副作用。
    const callController = new AbortController();
    const propagateAbort = (): void => callController.abort();
    if (effectiveSignal.aborted) {
      callController.abort();
    } else {
      effectiveSignal.addEventListener('abort', propagateAbort, { once: true });
    }
    const toolStartedAt = Date.now();
    try {
      const toolTimeoutMs = this.toolTimeouts[call.name] ?? DEFAULT_TOOL_TIMEOUT_MS;
      const result = await withTimeout(
        this.session.toolRegistry.execute(call.name, call.arguments, {
          toolCallId: call.id,
          signal: callController.signal,
          ...(call.name === 'task' ? { notifyUsage, timeoutMs: toolTimeoutMs } : {}),
        }),
        toolTimeoutMs,
        effectiveSignal,
        () => callController.abort()
      );
      return { call, result, success: true, toolDurationMs: Math.round(Date.now() - toolStartedAt) };
    } catch (err) {
      const errorMessage = toErrorMessage(err);
      log.error(`Tool execution failed: ${call.name}`, { error: err });
      return {
        call,
        result: { error: errorMessage },
        success: false,
        errorMessage,
        toolDurationMs: Math.round(Date.now() - toolStartedAt),
      };
    } finally {
      effectiveSignal.removeEventListener('abort', propagateAbort);
    }
  }

  private async buildToolMessage(
    { call, success, toolDurationMs }: ToolCallRecord,
    result: unknown,
    original: string,
    signal: AbortSignal,
  ) {
    let content = original;
    let spilledPath: string | undefined;
    if (this.toolOutputTruncation) {
      const truncated = await truncateToolOutput(original, call.name, this.toolOutputTruncation, signal);
      content = truncated.content;
      spilledPath = truncated.spilledPath;
    }

    let metadata: Record<string, unknown> | undefined;
    if (this.toolContextConfig) {
      const summary = prepareHistorySummary(
        {
          toolName: call.name,
          args: call.arguments,
          result,
          success,
          originalChars: original.length,
          spilledPath,
        },
        this.toolContextConfig
      );
      if (summary) {
        metadata = { [TOOL_SUMMARY_METADATA_KEY]: summary };
      }
    }

    return MessageFactory.tool(call.id, content, success, metadata, toolDurationMs);
  }
}
