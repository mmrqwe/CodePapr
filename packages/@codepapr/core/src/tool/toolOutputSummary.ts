/**
 * 工具上下文模式：控制工具输出变成「历史上下文」后的形态。
 *
 * 语义（与「发给 LLM 的内容」解耦）：
 *  - 工具结果产生时永远把全文发给 LLM（由截断管线 truncateToolOutput 约束大小）；
 *  - 若模式判定需要摘要，写入时一次性计算「冻结摘要」，存入 message.metadata.toolSummary；
 *  - 构建请求时保留最新一批及有限的近期网页全文，其他工具结果使用冻结摘要。
 *    该替换是消息数组的纯函数，实时路径与重建路径字节一致。
 *
 * 三种模式（写入时一次性冻结，缓存安全）：
 *  - full:    不产生冻结摘要，历史永远保留全文（等价于关闭本机制）。
 *  - summary: 总是产生冻结摘要。
 *  - auto:    原始输出字符数 > autoThresholdChars 时产生冻结摘要。
 *
 * 交互类工具（question / todo / skill）永不摘要。
 *
 * 重输出工具（分析类 graph/lsp/diagnostics/git、执行类 bash/browser/webfetch）
 * 由 DEFAULT_TOOL_CONTEXT_OVERRIDES 给出 'auto' 底线，组合根经 resolveToolContextOverrides
 * 与用户 override 合并（用户显式设置优先）：小输出保持全文，超阈值的大输出在历史中摘要。
 * 子代理 task 例外：基线为 'full'，mentor/子代理的结论在历史中永久保留全文——
 * 头+尾 3 行摘要会让模型下一轮就丢失结论中段（见 NewiPod 会话）；用户显式 override
 * 仍可改回 auto/summary。
 *
 * 冻结摘要不是内容切片，而是结构化卡片：
 *  `[工具] ✓/✗ | 关键参数` → `规模统计（基于原始输出）` → `头+尾预览`
 *  → `完整输出: {落盘路径}（可用 read 回读）`（仅当截断管线已落盘），整卡钳制 summaryMaxChars。
 */

import type { IMessage } from '@codepapr/types';
import { sortedStringify } from '@codepapr/common';
import { describeOutput, previewSlice, truncatePreview, withOutputNotice } from './toolOutputPreview';

export { headTailPreview } from './toolOutputPreview';

export type ToolContextMode = 'full' | 'summary' | 'auto';

export interface ToolContextConfig {
  defaultMode: ToolContextMode;
  overrides: Record<string, ToolContextMode>;
  summaryMaxChars: number;
  autoThresholdChars: number;
}

/** 冻结摘要在 message.metadata 中的键。构建请求时据此替换历史工具消息内容。 */
export const TOOL_SUMMARY_METADATA_KEY = 'toolSummary';

export const DEFAULT_SUMMARY_MAX_CHARS = 500;
export const DEFAULT_AUTO_THRESHOLD_CHARS = 5_000;

/**
 * 重输出工具的 built-in 底线覆盖：分析类（graph/lsp/diagnostics/git）、执行类
 * （bash/browser/webfetch）默认 'auto'——小输出保持全文，超阈值的大输出
 * （findReferences、大 diff、项目级诊断、构建日志）在历史中摘要。
 * 与 UI 设置的分类覆盖对齐（设置面板按「分析」「执行」整类共享下拉）。
 *
 * 子代理 task 的底线是 'full'：全仓库唯一一处「结论性长文本」出口，
 * mentor/explore/scout 的答复一旦被 auto 摘要成「前 3 行 + 后 3 行」，
 * 主代理下一轮就会以为「回复被工具截断」。上下文增长由 task 调用频率和
 * 用户显式 override（auto/summary）控制，不用默认值省 token。
 */
export const DEFAULT_TOOL_CONTEXT_OVERRIDES: Readonly<Record<string, ToolContextMode>> = {
  graph: 'auto',
  lsp: 'auto',
  diagnostics: 'auto',
  git: 'auto',
  bash: 'auto',
  browser: 'auto',
  webfetch: 'auto',
  task: 'full',
};

/** 组合根合并覆盖：built-in 底线在下，用户显式 override 在上（用户优先）。 */
export function resolveToolContextOverrides(
  userOverrides: Record<string, ToolContextMode>
): Record<string, ToolContextMode> {
  return { ...DEFAULT_TOOL_CONTEXT_OVERRIDES, ...userOverrides };
}

const PROTECTED_TOOLS = new Set(['question', 'todo', 'skill']);

export function resolveToolContextMode(
  toolName: string,
  config: ToolContextConfig
): ToolContextMode {
  if (PROTECTED_TOOLS.has(toolName)) return 'full';
  return config.overrides[toolName] ?? config.defaultMode;
}

function str(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  return sortedStringify(value);
}

function arg(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  return typeof v === 'string' ? v : '';
}

/** 工具路径参数兼容：新定义用 relativePath，旧数据可能是 path / filePath。 */
function pathArg(args: Record<string, unknown>): string {
  return arg(args, 'relativePath') || arg(args, 'path') || arg(args, 'filePath');
}

function readRangeSuffix(args: Record<string, unknown>): string {
  const symbol = arg(args, 'symbol');
  if (symbol) return ` (symbol: ${truncatePreview(symbol, 40)})`;
  const start = args.startLine;
  const end = args.endLine;
  const around = args.aroundLine;
  if (typeof start === 'number' && typeof end === 'number') return ` (L${start}-${end})`;
  if (typeof start === 'number') return ` (L${start}-)`;
  if (typeof around === 'number') return ` (around L${around})`;
  return '';
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function summarizeBash(args: Record<string, unknown>, result: unknown, success: boolean): string {
  const cmd = truncatePreview(arg(args, 'command'), 120);
  const data = asObject(result);
  if (typeof data.stdout === 'string' || typeof data.stderr === 'string') {
    const failed = !success || data.timedOut === true || data.status === null ||
      (typeof data.status === 'number' && data.status !== 0);
    const status = data.timedOut === true ? '超时' : typeof data.status === 'number'
      ? `退出码 ${data.status}` : data.status === null ? '未返回退出码' : '';
    const stdout = arg(data, 'stdout');
    const stderr = arg(data, 'stderr');
    const limit = stdout && stderr ? 60 : 120;
    const channels = [`[bash] ${failed ? '✗' : '✓'}`, status, cmd].filter(Boolean).join(' | ');
    const lines = [channels];
    for (const [name, text] of [['stdout', stdout], ['stderr', stderr]] as const) {
      if (!text) continue;
      const detail = describeOutput(text, { headChars: limit, tailChars: limit });
      lines.push(`${name} ${detail.lines} 行 / ${text.length} 字符`, detail.preview);
    }
    return lines.join('\n');
  }
  const output = str(result);
  const detail = describeOutput(output);
  return [
    `[bash] ${success ? '✓' : '✗'} | ${cmd}`,
    `输出 ${output.length.toLocaleString()} 字符 / ${detail.lines} 行`,
    detail.preview,
  ].filter(Boolean).join('\n');
}

function summarizeRead(args: Record<string, unknown>, result: unknown, success: boolean): string {
  const data = asObject(result);
  const output = typeof data.content === 'string' ? data.content : str(result);
  const detail = describeOutput(output);
  const partial = data.truncatedByRange || data.truncatedByBytes;
  const range = partial && typeof data.startLine === 'number' && typeof data.endLine === 'number'
    ? ` L${data.startLine}-${data.endLine}` : '';
  const total = partial && typeof data.totalLines === 'number' ? ` / 共 ${data.totalLines} 行` : '';
  return [
    `[read] ${success ? '✓' : '✗'} | ${pathArg(args) || arg(data, 'path')}${readRangeSuffix(args)}`,
    `${detail.lines} 行 / ${output.length.toLocaleString()} 字符${partial ? '（已截断' + range + total + '）' : ''}`,
    detail.preview,
  ].filter(Boolean).join('\n');
}

function summarizeWrite(args: Record<string, unknown>, result: unknown, success: boolean): string {
  const path = pathArg(args);
  const status = success ? '✓' : '✗';
  const content = arg(args, 'content');
  return `[write] ${status} | ${path} | ${content.length.toLocaleString()} 字符`;
}

function summarizeEdit(args: Record<string, unknown>, result: unknown, success: boolean): string {
  const path = pathArg(args);
  const status = success ? '✓' : '✗';
  const oldChars = arg(args, 'search').length;
  const newChars = arg(args, 'replace').length;
  return oldChars || newChars
    ? `[edit] ${status} | ${path} | -${oldChars}/+${newChars} 字符`
    : `[edit] ${status} | ${path}`;
}

function summarizePatch(args: Record<string, unknown>, result: unknown, success: boolean): string {
  const status = success ? '✓' : '✗';
  const patches = Array.isArray(args.patches) ? args.patches : [];
  const files = new Set<string>();
  let oldChars = 0;
  let newChars = 0;
  for (const p of patches) {
    if (!p || typeof p !== 'object') continue;
    const item = p as Record<string, unknown>;
    if (typeof item.relativePath === 'string' && item.relativePath) files.add(item.relativePath);
    if (typeof item.search === 'string') oldChars += item.search.length;
    if (typeof item.replace === 'string') newChars += item.replace.length;
  }
  return `[patch] ${status} | ${files.size} 个文件 / ${patches.length} 块 | -${oldChars}/+${newChars} 字符`;
}

function summarizeSearch(
  tool: 'grep' | 'glob', args: Record<string, unknown>, result: unknown, success: boolean,
): string {
  const data = asObject(result);
  const query = arg(args, 'query') || arg(args, 'pattern');
  const semantic = tool === 'grep' && args.semantic === true ? ' (语义)' : '';
  const header = `[${tool}] ${success ? '✓' : '✗'} | ${query}${semantic}`;
  const flags = [
    data.truncated && '已截断',
    (data.degraded || data.regexDegraded) && '已降级',
    typeof data.skippedFiles === 'number' && data.skippedFiles > 0 && `跳过 ${data.skippedFiles} 个文件`,
  ].filter(Boolean);
  const matches = data.matches ?? data.symbols;
  let count: number;
  let directories = 0;
  let preview: string;
  if (Array.isArray(matches)) {
    count = matches.length;
    if (tool === 'glob') {
      for (const entry of matches) if (entry?.isDir === true) directories++;
    }
    preview = matches.slice(0, 5).map(entry => {
      if (typeof entry === 'string') return entry;
      const item = asObject(entry);
      const path = arg(item, 'path') || arg(item, 'relativePath');
      if (tool === 'glob') return path + (item.isDir ? '/' : '');
      const line = typeof item.line === 'number' ? ':' + item.line : '';
      return `${path}${line} ${arg(item, 'preview') || arg(item, 'name')}`.trim();
    }).join('\n');
  } else if (success && typeof result === 'string') {
    const lines = result.split('\n').filter(Boolean);
    count = lines.length;
    preview = lines.slice(0, 5).join('\n');
  } else {
    return [header, truncatePreview(arg(data, 'error') || str(result), 300)].join('\n');
  }
  const stats = tool === 'grep' ? `${count} 条匹配`
    : `${count - directories} 个文件` + (directories ? ` / ${directories} 个目录` : '');
  return [header, [stats, ...flags].join(' | '), truncatePreview(preview, 300)].filter(Boolean).join('\n');
}

function summarizeBrowser(args: Record<string, unknown>, result: unknown, success: boolean): string {
  const action = arg(args, 'action');
  const url = arg(args, 'url');
  const status = success ? '✓' : '✗';
  const output = str(result);
  return [
    `[browser] ${status} | ${action}${url ? ` | ${url}` : ''}`,
    `输出 ${output.length.toLocaleString()} 字符`,
  ].join('\n');
}

function summarizeWebfetch(args: Record<string, unknown>, result: unknown, success: boolean, maxChars: number): string {
  const url = arg(args, 'url');
  const status = success ? '✓' : '✗';
  const output = str(result);
  const header = `[webfetch] ${status} | ${url} | ${output.length} 字符`;
  const body = result && typeof result === 'object' && 'content' in result
    ? str(result.content) : output;
  const text = body.replace(/\s+/g, ' ').trim();
  const available = maxChars - header.length - 1;
  if (available < 8) return header;
  // 网页通常只有一行，导航和页脚之间的正文也要留下可核对的片段。
  const n = Math.floor((available - 2) / 3);
  const middle = Math.floor((text.length - n) / 2);
  const preview = text.length <= available ? text :
    [previewSlice(text, 0, n), previewSlice(text, middle, middle + n), previewSlice(text, text.length - n)].join('…');
  return header + '\n' + preview;
}

function summarizeGit(args: Record<string, unknown>, result: unknown, success: boolean): string {
  const action = arg(args, 'action');
  const status = success ? '✓' : '✗';
  const output = str(result);
  const lines = output.split('\n');
  const preview = lines.slice(0, 3).join('\n');
  return [
    `[git] ${status} | ${action}`,
    `${output.length.toLocaleString()} 字符`,
    preview ? truncatePreview(preview, 200) : '',
  ].filter(Boolean).join('\n');
}

/**
 * 子代理结果形状为 { agent, content, steps }（__subagentToolInvocations 已在 Agent 层剥离）。
 * 预览针对子代理最终答复 content 做头+尾；无 content（如失败 { error }）时回退整体序列化。
 */
function summarizeTask(args: Record<string, unknown>, result: unknown, success: boolean): string {
  const agentName = arg(args, 'agent');
  const status = success ? '✓' : '✗';
  const record = result && typeof result === 'object' ? (result as Record<string, unknown>) : null;
  const content = record && typeof record.content === 'string' ? record.content : str(result);
  const stepCount = record && Array.isArray(record.steps) ? (record.steps as unknown[]).length : undefined;
  const detail = describeOutput(content);
  return [
    `[task] ${status} | ${agentName}${stepCount !== undefined ? ` | ${stepCount} 步` : ''}`,
    `${detail.lines} 行 / ${content.length.toLocaleString()} 字符`,
    detail.preview,
  ].filter(Boolean).join('\n');
}

function summarizeGeneric(toolName: string, args: Record<string, unknown>, outputChars: number, success: boolean): string {
  const status = success ? '✓' : '✗';
  const argKeys = Object.keys(args).slice(0, 3);
  const argSummary = argKeys.map((k) => `${k}=${truncatePreview(str(args[k]), 60)}`).join(', ');
  return [
    `[${toolName}] ${status}${argSummary ? ` | ${argSummary}` : ''}`,
    `输出 ${outputChars.toLocaleString()} 字符`,
  ].join('\n');
}

const SUMMARIZERS: Record<
  string,
  (args: Record<string, unknown>, result: unknown, success: boolean, maxChars: number) => string
> = {
  bash: summarizeBash,
  read: summarizeRead,
  write: summarizeWrite,
  edit: summarizeEdit,
  patch: summarizePatch,
  grep: (args, result, success) => summarizeSearch('grep', args, result, success),
  glob: (args, result, success) => summarizeSearch('glob', args, result, success),
  browser: summarizeBrowser,
  webfetch: summarizeWebfetch,
  git: summarizeGit,
  task: summarizeTask,
};

function summaryLimit(value: number) {
  return Number.isFinite(value) ? Math.max(1, Math.floor(value)) : DEFAULT_SUMMARY_MAX_CHARS;
}

export function summarizeToolOutput(
  toolName: string,
  args: Record<string, unknown>,
  result: unknown,
  success: boolean,
  maxChars: number,
  originalChars?: number,
): string {
  maxChars = summaryLimit(maxChars);
  const summarizer = SUMMARIZERS[toolName];
  const raw = summarizer
    ? summarizer(args, result, success, maxChars)
    : summarizeGeneric(toolName, args, originalChars ?? str(result).length, success);
  return truncatePreview(raw, maxChars);
}

export interface HistorySummaryInput {
  toolName: string;
  args: Record<string, unknown>;
  result: unknown;
  success: boolean;
  /** 原始输出字符数（截断前），用于 auto 阈值判定与卡片统计。 */
  originalChars: number;
  /** 截断管线已落盘时复用其路径，作为摘要里的回读指针；不重复写盘。 */
  spilledPath?: string;
}

/**
 * 写入时计算冻结摘要。返回 undefined 表示该结果在历史中保留全文
 * （full 模式 / auto 未超阈值 / 保护工具）。
 */
export function prepareHistorySummary(
  input: HistorySummaryInput,
  config: ToolContextConfig
): string | undefined {
  const mode = resolveToolContextMode(input.toolName, config);
  if (mode === 'full') return undefined;

  const shouldSummarize =
    mode === 'summary' || input.originalChars > config.autoThresholdChars;
  if (!shouldSummarize) return undefined;

  const limit = summaryLimit(config.summaryMaxChars);
  const body = summarizeToolOutput(input.toolName, input.args, input.result, input.success, limit, input.originalChars);
  return input.spilledPath
    ? withOutputNotice(body, `完整输出: ${input.spilledPath}（可用 read 回读）`, limit, input.spilledPath)
    : body;
}

// 从持久化的卡片识别网页，旧版只含 URL 和字数的摘要也适用。
export function webPageInfo(msg: IMessage) {
  const summary = msg.metadata?.[TOOL_SUMMARY_METADATA_KEY];
  if (msg.role !== 'tool' || typeof summary !== 'string' || !summary.startsWith('[webfetch] ✓ | ')) return;
  return { url: summary.split(' | ', 2)[1], chars: msg.content.length };
}

/** 请求构建与预算计量共享规则。相同 URL 只保留最近一次，避免重复消耗上下文。 */
export function recentWebPages<T>(items: readonly T[], info: (item: T) => ReturnType<typeof webPageInfo>) {
  const keep = new Set<number>();
  const seen = new Set<string>();
  let remaining = 48_000;
  for (let i = items.length - 1; i >= 0 && seen.size < 4; i--) {
    const page = info(items[i]!);
    if (!page?.url || seen.has(page.url)) continue;
    seen.add(page.url);
    if (page.chars > remaining) continue;
    remaining -= page.chars;
    keep.add(i);
  }
  return keep;
}

/**
 * 历史上下文摘要：保护最新一批和近期网页。
 *
 * 纯函数（只依赖消息数组），实时路径与重建路径共用，字节一致：
 *  - 最新一批 = 从尾部数第一个带 toolCalls 的 assistant 轮的工具结果，保持全文
 *    （LLM 刚拿到、正要据此推理；用户新消息追加后它也多保留一轮全文）；
 *  - 其余带 metadata.toolSummary 的 tool 消息替换为冻结摘要；
 *  - 无冻结摘要（full 模式 / 保护工具 / 旧数据）原样保留。
 *
 * 只修改返回的副本，不修改入参数组。
 */
export function applyHistoryToolSummaries(messages: IMessage[]): IMessage[] {
  // Gateways can restart generated IDs at tool-call-0 in every reply.
  // Keep the same positional batch boundary as measureLogWireFootprint.
  let latestBatchStart = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      latestBatchStart = i + 1;
      break;
    }
  }

  let changed = false;
  const pages = recentWebPages(messages, webPageInfo);
  const result = messages.map((msg, index) => {
    if (msg.role !== 'tool' || !msg.toolResult) return msg;
    const summary = msg.metadata?.[TOOL_SUMMARY_METADATA_KEY];
    if (typeof summary !== 'string') return msg;
    if (index >= latestBatchStart || pages.has(index)) return msg;
    changed = true;
    return {
      ...msg,
      content: summary,
      toolResult: { ...msg.toolResult, result: summary },
    };
  });
  return changed ? result : messages;
}
