import type { IToolCall } from '@codepapr/types';
import { Logger } from '@codepapr/common';
import { isBillingErrorCode, ProviderRequestError } from './ILLMProvider';
import { connectionErrorText, type ConnectionProfile } from './connectionPrivacy';
import { validateToolText } from './streamUnicode';
import { confirmStreamCancellation } from './requestTransport';

interface StreamingToolCallDelta {
  index?: number;
  id?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

export interface StreamingToolCallState {
  id: string;
  name: string;
  argumentsText: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function safeParseToolArguments(
  rawArguments: string,
  allowMissingClosers = true,
): Record<string, unknown> {
  const trimmed = rawArguments.trim();
  if (!trimmed) {
    return {};
  }

  const formatParseError = (reason: string): Record<string, unknown> => {
    const preview =
      trimmed.length > 500 ? trimmed.slice(0, 500) + '…' : trimmed;
    return {
      _parseError: true,
      error: reason,
      _raw: preview,
    };
  };

  try {
    const parsed = JSON.parse(trimmed);
    if (!isPlainObject(parsed)) {
      return formatParseError(
        `JSON 根节点非对象结构 (解析为 ${Array.isArray(parsed) ? '数组' : typeof parsed})`
      );
    }
    return parsed;
  } catch (firstError) {
    const repaired = attemptJsonRepair(trimmed, allowMissingClosers);
    if (repaired) {
      try {
        const parsed = JSON.parse(repaired);
        if (isPlainObject(parsed)) {
          return parsed;
        }
      } catch {
        // 修复未能恢复可解析的 JSON，继续抛出原始错误
      }
    }

    return formatParseError(
      `JSON 解析失败: ${(firstError as SyntaxError).message}`
    );
  }
}

function attemptJsonRepair(text: string, allowMissingClosers: boolean): string | null {
  let repaired = text.trim();

  // 只剥离包围整个参数对象的围栏。参数内可能是原样写入文件的 Markdown。
  repaired = repaired.replace(/^```(?:json)?\s*([\s\S]*)```$/i, '$1').trim();

  repaired = escapeRawControlCharsInStrings(repaired);

  repaired = repaired.replace(/,\s*$/, '');

  // 括号计数与尾逗号清理必须避开字符串字面量：代码内容里天然包含 `{`/`}`/`,`
  // （如 "enum E { A, }"），旧实现全局计数+全局替换会把字符串值静默改成
  // 另一段「合法但语义不同」的 JSON 传给工具。
  const missing = missingClosers(repaired);
  if (missing === null || (!allowMissingClosers && missing)) return null;
  repaired += missing;

  repaired = stripTrailingCommasOutsideStrings(repaired);

  if (repaired !== text.trim()) {
    return repaired;
  }
  return null;
}

function missingClosers(text: string): string | null {
  const closers: string[] = [];
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') closers.push('}');
    else if (ch === '[') closers.push(']');
    else if ((ch === '}' || ch === ']') && closers.pop() !== ch) return null;
  }
  return inString ? null : closers.reverse().join('');
}

function stripTrailingCommasOutsideStrings(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === '\\') {
        if (i + 1 < text.length) {
          out += text[i + 1];
          i++;
        }
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      // 仅当逗号之后（跳过空白）紧跟 } 或 ] 时才视为尾逗号丢弃
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) {
        j++;
      }
      if (j < text.length && (text[j] === '}' || text[j] === ']')) {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

// 模型常把多行 SQL/脚本直接塞进 JSON 字符串值，留下未转义的换行/制表符，
// 导致 "Unterminated string" 解析失败。这里在字符串字面量内把这些原始控制字符转义掉。
function escapeRawControlCharsInStrings(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') {
        out += ch;
        if (i + 1 < text.length) {
          out += text[i + 1];
          i++;
        }
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
        continue;
      }
      if (ch === '\n') {
        out += '\\n';
        continue;
      }
      if (ch === '\r') {
        out += '\\r';
        continue;
      }
      if (ch === '\t') {
        out += '\\t';
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"') {
      inString = true;
    }
    out += ch;
  }
  return out;
}

export function sanitizeToolCallArguments(
  args: Record<string, unknown>
): Record<string, unknown> {
  // 只处理 safeParseToolArguments 解析失败时写入的标记对象（_parseError:true）。
  // 旧实现对一切参数对象无条件剔除 error/_raw/_parseError 三个键——合法 schema
  // 含 `error` 参数的工具在历史回传时该参数被静默丢弃，模型下一轮看到的
  // 工具参数与当初实际执行的不一致。
  if (args._parseError !== true) {
    return args;
  }
  return { _error: String(args.error ?? 'JSON 解析失败') };
}

export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000;

/** 无输出等待提示的默认间隔（毫秒）：流在线但持续没有真实输出时，每隔该
 *  时长回调一次 onWait，让 UI 能显示「仍在等待」。仅作状态可见，不参与
 *  超时判定（超时仍由 idleTimeoutMs 负责）。 */
export const DEFAULT_STREAM_WAIT_NOTIFY_INTERVAL_MS = 15_000;

export class StreamIdleTimeoutError extends Error {
  readonly retriable: boolean;
  readonly idleTimeoutMs: number;

  constructor(idleTimeoutMs: number, retriable = true) {
    super(
      `Stream idle timeout: no model output received for ${Math.round(idleTimeoutMs / 1000)}s`
    );
    this.name = 'StreamIdleTimeoutError';
    this.idleTimeoutMs = idleTimeoutMs;
    this.retriable = retriable;
  }
}

export interface ReadSseStreamOptions {
  /** 空闲超时（毫秒）：距上次「真实输出」超过该时长即判超时。真实输出由
   *  onData 返回值定义（见 SseDataHandler）；SSE 注释/空块/心跳不算进度，
   *  所以网关靠心跳续命的假活连接同样会在该时长后超时并走流层重连。
   *  <=0 关闭超时与等待提示。 */
  idleTimeoutMs?: number;
  /** onWait 的触发间隔（毫秒，缺省 DEFAULT_STREAM_WAIT_NOTIFY_INTERVAL_MS）。 */
  waitNotifyIntervalMs?: number;
  /** 无真实输出期间周期回调，waitMs = 距上次真实输出的时长。 */
  onWait?: (waitMs: number) => void;
}

/** SSE data 载荷处理器：
 *  - 返回 true 表示该载荷产生了**真实模型输出**（reasoning/content/tool-call
 *    delta），会重置空闲计时器；
 *  - 返回 'done' 表示收到协议终止事件，立即结束，不等网关关闭 HTTP 连接；
 *  - 不返回或返回 false（心跳、usage-only、message_start 等元数据）不算
 *    进度，空闲计时器继续走——这正是「心跳不续命」的落点。 */
export type SseDataHandler = (payload: string) => boolean | 'done' | void;

const log = new Logger('SSE');
class InvalidStreamEncoding extends Error {}

export function rejectBrokenToolBatch(provider: string): never {
  throw new ProviderRequestError({
    provider, retriable: false,
    message: 'Incomplete or malformed tool stream. No tools from this batch were executed.',
  });
}

/** Keep gateway noise compatible. Dropping an argument fragment can still leave
 *  valid JSON that writes different content or even targets a different file. */
export function parseSseChunk<T>(provider: string, payload: string, toolsStarted: boolean): T | null {
  try {
    return JSON.parse(payload) as T;
  } catch {
    if ((toolsStarted && payload.startsWith('{')) ||
        /"(?:tool_calls|tool_use|function_call|partial_json|input_json_delta|response\.function_call_arguments\.)/.test(payload)) {
      rejectBrokenToolBatch(provider);
    }
    log.warn('SSE chunk parse failed, skipping', { provider, lineLength: payload.length });
    return null;
  }
}

export async function readSseStream(
  response: Response,
  onData: SseDataHandler,
  signal?: AbortSignal,
  options?: ReadSseStreamOptions
): Promise<void> {
  if (!response.body) {
    throw new Error('Streaming response body is not available');
  }

  const idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  const waitNotifyIntervalMs =
    options?.waitNotifyIntervalMs ?? DEFAULT_STREAM_WAIT_NOTIFY_INTERVAL_MS;
  const onWait = options?.onWait;
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pendingLine = '';
  let trailingCR = false;
  const eventLines: string[] = [];
  // 进度计时基准：只被「真实输出」推进。每次 read 的剩余超时 = idleTimeoutMs
  // 减去「距上次真实输出的时长」——心跳/空块到达不会重置它。
  let lastProgressAt = Date.now();

  // 命名引用 + finally 移除：signal 常由 UI 长期持有，正常结束时不清理会让
  // 每次流式请求都泄漏一个监听器（并滞留 reader/response 引用）。
  let closed = false;
  const cancelReader = () => {
    if (closed) return;
    closed = true;
    // 清理失败不得掩盖终止事件或原始错误，也不能阻塞上层返回。
    return reader.cancel().then(() => true, () => false);
  };
  signal?.addEventListener('abort', cancelReader, { once: true });

  const consumeEvent = (lines: string[]) => {
    const payload = lines.length === 1 && lines[0].startsWith('data:')
      ? lines[0].slice(5).trim()
      : lines.filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n')
        .trim();

    if (payload) return onData(payload);
    // 部分网关即使请求了 SSE，也会在 HTTP 200 下直接返回 JSON 错误。
    // 将它交给同一套错误分类，避免把鉴权或上下文错误误判为断流。
    const raw = lines.join('\n').trim();
    return raw.startsWith('{') && raw.includes('"error"') ? onData(raw) : false;
  };

  const readChunk = () => {
    if (idleTimeoutMs <= 0) {
      return reader.read();
    }
    const remainingMs = idleTimeoutMs - (Date.now() - lastProgressAt);
    // 已缓冲的连续心跳可能让每次 read 先于定时器完成。
    if (remainingMs <= 0) throw new StreamIdleTimeoutError(idleTimeoutMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new StreamIdleTimeoutError(idleTimeoutMs));
      }, remainingMs);
    });
    const read = reader.read();
    // 超时先胜出后，落败的 read promise 仍可能稍后 reject（超时与断流同一
    // 瞬间发生）；不挂 handler 会成为 unhandled rejection。
    read.catch(() => undefined);
    return Promise.race([read, timeout]).finally(() => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    });
  };

  // 状态可见性：无真实输出期间周期性上报已等待时长。定时器回调抛错会成为
  // uncaughtException（Node sidecar 下直接崩进程），这里只做提示、必须吞掉。
  const waitTimer =
    onWait && idleTimeoutMs > 0 && waitNotifyIntervalMs > 0
      ? setInterval(() => {
          const waitMs = Date.now() - lastProgressAt;
          if (waitMs >= waitNotifyIntervalMs) {
            try {
              onWait(waitMs);
            } catch {
              // 提示回调失败不影响流读取
            }
          }
        }, waitNotifyIntervalMs)
      : undefined;

  try {
    while (!closed) {
      if (signal?.aborted) {
        throw new DOMException('Stream was cancelled', 'AbortError');
      }

      let chunk: Awaited<ReturnType<typeof readChunk>>;
      try {
        chunk = await readChunk();
      } catch (error) {
        if (signal?.aborted) throw new DOMException('Stream was cancelled', 'AbortError');
        // A transport can abort the body after returning HTTP 200. Only the
        // caller's signal denotes user cancellation. Providers retry broken streams.
        if ((error instanceof DOMException || error instanceof Error) && error.name === 'AbortError') {
          throw new Error('Response stream aborted by transport');
        }
        throw error;
      }
      const { done: readDone, value } = chunk;
      // reader.cancel() 会让挂起的 read 正常返回 done，用户取消仍须原样上抛。
      if (signal?.aborted) throw new DOMException('Stream was cancelled', 'AbortError');
      closed = readDone;
      let text: string;
      try {
        text = decoder.decode(value, { stream: !readDone });
      } catch {
        throw new InvalidStreamEncoding('Invalid UTF-8 in the response stream');
      }
      if (!text && !readDone) continue;
      // 只扫描新数据。整段工具参数可能分成上千个网络包，不能每次重扫未结束的行。
      if (trailingCR && text.startsWith('\n')) text = text.slice(1);
      trailingCR = text.endsWith('\r');
      const lines = text.split(/\r\n|[\r\n]/);
      lines[0] = pendingLine + lines[0];
      if (readDone) lines.push(''); // EOF 也提交未带空行分隔符的最后一个事件。
      else pendingLine = lines.pop() ?? '';
      for (const line of lines) {
        if (line) {
          eventLines.push(line);
          continue;
        }
        if (!eventLines.length) continue;
        const result = consumeEvent(eventLines);
        eventLines.length = 0;
        if (signal?.aborted) throw new DOMException('Stream was cancelled', 'AbortError');
        if (result === 'done') return;
        if (result === true) lastProgressAt = Date.now();
      }
    }
  } catch (error) {
    // An open body on idle or a retryable SSE error may still belong to an
    // active inference. Do not replay it until the transport confirms closure.
    if (isRetriableStreamError(error)) {
      const cancellation = cancelReader();
      if (cancellation && !(await confirmStreamCancellation(cancellation, signal))) {
        if (signal?.aborted) throw new DOMException('Stream was cancelled', 'AbortError');
        if (error instanceof StreamIdleTimeoutError) throw new StreamIdleTimeoutError(idleTimeoutMs, false);
        if (error instanceof ProviderRequestError) {
          throw new ProviderRequestError({ ...error, message: error.message, retriable: false });
        }
      }
    }
    throw error;
  } finally {
    if (waitTimer !== undefined) {
      clearInterval(waitTimer);
    }
    signal?.removeEventListener('abort', cancelReader);
    cancelReader();
    reader.releaseLock();
  }
}

/** 流层重试次数上限，不含首次请求。 */
export const DEFAULT_STREAM_MAX_RETRIES = 6;

/** 每次重试前的等待时长（毫秒），按重试次序取值：5s → 10s → 15s → 20s → 25s → 30s。
 *  给网络恢复留出时间，避免立即重连打在同一波故障上。 */
export const DEFAULT_STREAM_RETRY_DELAYS_MS: readonly number[] = [
  5_000, 10_000, 15_000, 20_000, 25_000, 30_000,
];

export function defaultStreamRetryDelayMs(attempt: number): number {
  const delays = DEFAULT_STREAM_RETRY_DELAYS_MS;
  return delays[Math.min(Math.max(attempt, 1), delays.length) - 1];
}

async function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new DOMException('Stream was cancelled', 'AbortError');
  }
  if (ms <= 0) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new DOMException('Stream was cancelled', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface StreamIdleRetryOptions {
  /** Retain nested connection retries for callers that configure both budgets. */
  retryExhaustedRequests?: boolean;
  /** 重试次数上限，必须为非负安全整数，0 禁止重试。缺省或无效时用默认值。
   *  已输出内容后同样允许重试：provider 通过 onRetry 发 stream-restart 事件，
   *  由消费方丢弃死掉的尝试产生的部分输出（见 isRetriableStreamError 注释）。 */
  maxRetries?: number;
  signal?: AbortSignal;
  onRetry?: (attempt: number, error: Error, maxRetries: number) => void;
  /** 每次重试前的等待时长（毫秒），attempt 从 1 开始。默认 5s → 10s → 15s → 20s → 25s → 30s。 */
  retryDelayMs?: (attempt: number) => number;
}

/** 流内确定性错误（配置、鉴权、上下文超限等）应标记 retriable=false。 */
export function isPersistentStreamErrorType(type: string | undefined): boolean {
  if (!type) return false;
  const normalized = type.trim().toLowerCase();
  return [
    'invalid_request_error',
    'invalid_request',
    'authentication_error',
    'invalid_api_key',
    'permission_error',
    'not_found_error',
    'model_not_found',
    'request_too_large',
    'context_length_exceeded',
    'content_filter',
    'insufficient_quota',
  ].includes(normalized);
}

/** 流内 error 事件里值得重试的类型（过载/限流）。 */
export function isRetriableStreamErrorType(type: string | undefined, code?: string): boolean {
  if (typeof type !== 'string' || isBillingErrorCode(code)) return false;
  const normalized = type.trim().toLowerCase();
  return normalized === 'overloaded_error' || normalized === 'rate_limit_error';
}

/** Chat Completions / Claude 的错误信封可能出现在 SSE 或 HTTP 200 JSON 中。 */
export function throwIfChatError(provider: string, payload: unknown, profile?: ConnectionProfile): void {
  if (!isPlainObject(payload)) return;
  const error = payload.error ?? (payload.type === 'error' ? payload : undefined);
  if (!error) return;
  const fields = isPlainObject(error) ? error : {};
  const type = typeof fields.type === 'string' ? fields.type : '';
  const code = typeof fields.code === 'string' ? fields.code : '';
  const detail = typeof error === 'string' ? error : fields.message ?? '未知错误';
  const label = provider === 'claude' ? 'Claude' : 'OpenAI-compatible';
  const kind = [type, code].filter(Boolean).join('/') || 'unknown';
  throw new ProviderRequestError({
    provider,
    message: connectionErrorText(`${label} API error (${kind}): ${detail}`, profile),
    retriable: isRetriableStreamErrorType(type || code, code),
  });
}

/** Preserve cancellation and classified API failures. Only a broken body is a transient stream error. */
export function rethrowStreamError(provider: string, error: unknown, profile: ConnectionProfile): never {
  if (error instanceof InvalidStreamEncoding) {
    throw new ProviderRequestError({ provider, message: error.message, retriable: false });
  }
  if ((error instanceof DOMException && error.name === 'AbortError')
    || error instanceof StreamIdleTimeoutError || error instanceof ProviderRequestError) {
    throw error;
  }
  const detail = connectionErrorText(error instanceof Error ? error.message : String(error), profile);
  throw new ProviderRequestError({ provider, message: `Stream interrupted: ${detail}`, retriable: true });
}

/** Network-level stream failures worth retrying: idle timeouts and
 *  provider-wrapped mid-stream breaks (connection reset / truncated body,
 *  e.g. reqwest "error decoding response body"). Retry is allowed even after
 *  output has been emitted — the provider emits a `stream-restart` event via
 *  onRetry so consumers can discard the partial output of the dead attempt. */
function isRetriableStreamError(err: unknown, retryExhaustedRequests = false): boolean {
  if (err instanceof StreamIdleTimeoutError) {
    return err.retriable;
  }
  return err instanceof ProviderRequestError && err.retriable &&
    (err.attempts === undefined || retryExhaustedRequests);
}

export async function withStreamIdleRetry<T>(
  runAttempt: () => Promise<T>,
  options: StreamIdleRetryOptions
): Promise<T> {
  const configuredMaxRetries = options.maxRetries ?? DEFAULT_STREAM_MAX_RETRIES;
  const maxRetries = Number.isSafeInteger(configuredMaxRetries) && configuredMaxRetries >= 0
    ? configuredMaxRetries
    : DEFAULT_STREAM_MAX_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? defaultStreamRetryDelayMs;
  let attempt = 0;
  for (;;) {
    try {
      return await runAttempt();
    } catch (err) {
      if (
        isRetriableStreamError(err, options.retryExhaustedRequests) &&
        !options.signal?.aborted &&
        attempt < maxRetries
      ) {
        attempt += 1;
        options.onRetry?.(attempt, err as Error, maxRetries);
        await abortableDelay(retryDelayMs(attempt), options.signal);
        continue;
      }
      throw err;
    }
  }
}

export function applyStreamingToolCallDeltas(
  states: StreamingToolCallState[],
  deltas: StreamingToolCallDelta[],
  provider = 'openai',
): StreamingToolCallState[] {
  for (const delta of deltas) {
    const id = delta.id?.trim();
    let index: number;
    if (typeof delta.index === 'number') {
      index = delta.index;
    } else if (id) {
      const existing = states.findIndex((s) => s && s.id === id);
      index = existing !== -1 ? existing : states.length;
    } else {
      index = states.length > 0 ? states.length - 1 : 0;
    }

    // Compatible gateways send empty placeholders until the ID arrives,
    // or on every continuation. A different real ID cannot own this prefix.
    const current = states[index] ?? { id: '', name: '', argumentsText: '' };
    if (id && current.id && current.id !== id) rejectBrokenToolBatch(provider);

    states[index] = {
      ...current,
      id: id || current.id,
      name: delta.function?.name ? `${current.name}${delta.function.name}` : current.name,
      argumentsText: delta.function?.arguments
        ? `${current.argumentsText}${delta.function.arguments}`
        : current.argumentsText,
    };
  }

  return states;
}

export function finalizeStreamingToolCalls(
  states: StreamingToolCallState[],
  streamProvider?: string,
): IToolCall[] | undefined {
  if (states.length === 0) {
    return undefined;
  }

  // 只遍历实际存在的序号，跳过稀疏数组空洞。
  const toolCalls: IToolCall[] = [];
  for (const [index, state] of Object.entries(states)) {
    if (!state) {
      continue;
    }
    // A terminal SSE marker is not proof that the final argument delta arrived.
    const args = safeParseToolArguments(state.argumentsText, !streamProvider);
    if (streamProvider && (!state.name.trim() || args._parseError === true)) {
      rejectBrokenToolBatch(streamProvider);
    }
    if (streamProvider) validateToolText(streamProvider, state, args);
    toolCalls.push({ id: state.id || `tool-call-${index}`, name: state.name, arguments: args });
  }
  return toolCalls.length > 0 ? toolCalls : undefined;
}
