/**
 * memoryTurnPipeline（v5）：MEMORY.md 两个维护卡点的接线层。
 *
 * - 卡点 1（交付）：回合结束处异步调 curator（fire-and-forget，不阻塞回合收尾）。
 *   双信号门命中走 update 模式；文件预算达压力线（≥90% 硬顶）时切 consolidate。
 *   无变化或被校验拒绝且文件未变则节流。临时故障等待短暂冷却后可在下一回合重试。
 *   素材 = 本轮用户原话 + 最终 assistant 文本
 *   （绝不含工具输出）。
 * - 卡点 2（pre-compact）：epoch 提交前，无条件、带超时 await curator；文件达
 *   压力线时同样切 consolidate 模式。素材 = 本次压缩将折叠的 v4 骨架
 *   中来源明确的项目问答。压缩本来就重置前缀缓存，这一刀的缓存成本
 *   为零；且写入发生在 epoch 重渲染 Bootstrap 之前，新记忆立刻随 epoch 生效。
 *
 * 两个卡点都绝不抛错、绝不阻塞主流程（AbortError 除外语义在这里不适用：curator
 * 超时/失败只记审计）。pre-compact 超时即 abort 在飞会话 + 写盘前 aborted 检查，
 * 不允许压缩提交后迟到落盘（记忆与 epoch 的时序始终可解释）。最近一次动作记录在
 * 模块状态里，供面板展示「curator 状态行」；每次动作另追加 JSON 行到
 * `.CodePapr/logs/memory-curator.log`（best-effort，滚动保留最近若干条）——
 * 内存审计重启即失，事故后需要能查「为什么没整理」。
 */

import { invoke } from '@tauri-apps/api/core';
import type { CompactionSettings, UIMessage } from './types';
import type { WorkMode } from '../../utils/agentPrompts';
import {
  buildProjectMemoryCompactionMaterial,
  buildTurnMaterial,
  detectTurnMemorySignals,
  shouldRunDeliveryCurator,
  takeProjectMemoryTurn,
  type GateMessage,
} from '../../utils/memoryGate';
import { getMemoryMdPressure, readMemoryMdSnapshot } from '../../utils/memoryFile';
import {
  runMemoryCurator,
  type CuratorOutcome,
  type MemoryCuratorMode,
} from '../../utils/memoryCuratorRunner';

const PRE_COMPACT_TIMEOUT_MS = 20_000;
const DELIVERY_TIMEOUT_MS = 120_000;
const CURATOR_LOG_PATH = '.CodePapr/logs/memory-curator.log';
const CURATOR_LOG_MAX_ENTRIES = 20;
const DEFERRED_MATERIAL_LIMIT = 3;
const DEFERRED_MATERIAL_MAX_CHARS = 12_000;
const TRANSIENT_RETRY_DELAY_MS = 30_000;

export interface CuratorAuditEntry {
  kind: CuratorOutcome['kind'] | 'timeout' | 'skipped';
  reasons?: string[];
  at: number;
  /** 触发卡点：turn=交付，compact=压缩前。 */
  trigger: 'turn' | 'compact';
  /** 本轮模式：update=常规归整，consolidate=预算压力整理（ADR-017）。 */
  mode?: MemoryCuratorMode;
}

const lastOutcome = new Map<string, CuratorAuditEntry>();
const curatorQueue = new Map<string, Promise<void>>();
const curatorLogQueue = new Map<string, Promise<void>>();
const deferredMaterial = new Map<string, string[]>();
const retryAfter = new Map<string, { currentRevision: string | undefined; until: number }>();

interface RetrySource {
  sessionId: string;
  startMessageId: string;
  endMessageId: string;
  trigger: 'turn' | 'compact';
}

interface PendingRetry {
  id: string;
  trigger: RetrySource['trigger'];
  messages: GateMessage[];
}

function retrySource(sessionId: string | undefined, trigger: RetrySource['trigger'], messages: readonly GateMessage[]): RetrySource | undefined {
  const startMessageId = messages[0]?.id;
  const endMessageId = messages.at(-1)?.id;
  return sessionId && startMessageId && endMessageId ? { sessionId, startMessageId, endMessageId, trigger } : undefined;
}

async function loadRetries(workspacePath: string): Promise<PendingRetry[]> {
  try {
    const result = await invoke<PendingRetry[]>('project_memory_retry', { workspacePath, request: { kind: 'load' } });
    return Array.isArray(result) ? result : [];
  } catch {
    return [];
  }
}

async function updateRetries(workspacePath: string, request: { kind: 'defer'; source: RetrySource } | { kind: 'complete'; ids: string[] }): Promise<boolean> {
  try {
    await invoke('project_memory_retry', { workspacePath, request });
    return true;
  } catch (error) {
    console.warn('[memory-curator] Could not update pending retries:', error);
    return false;
  }
}

/**
 * 预算压力整理节流：记录上次无变化或被校验拒绝时的文件内容。文件未变时，
 * 无信号与「仅有成功测试/构建」都不再重试。显式记住、持久禁令、记忆候选
 * 可以破墙（新事实还得有机会写进去）。成功落盘后清墙；内容仍超线则下一回合
 * 再试一次，直到压到目标线或再次被拒绝。
 */
const consolidationWall = new Map<string, string>();

export function getLastCuratorOutcome(workspacePath: string): CuratorAuditEntry | undefined {
  return lastOutcome.get(workspacePath.trim());
}

/** 测试/登出清理用。 */
export function clearCuratorOutcomes(): void {
  lastOutcome.clear();
  consolidationWall.clear();
  deferredMaterial.clear();
  retryAfter.clear();
}

/** 追加审计行到 .CodePapr/logs/memory-curator.log（best-effort，不阻塞主流程）。 */
async function writeCuratorLog(
  workspacePath: string,
  entry: CuratorAuditEntry,
  pressure: { tokens: number; lines: number } | null
): Promise<void> {
  try {
    const previous = await invoke<string | null>('read_memory_file', {
      workspacePath: workspacePath.trim(),
      auditLog: true,
    });
    const lines = (previous ?? '')
      .split('\n')
      .filter((line) => line.trim())
      .slice(-(CURATOR_LOG_MAX_ENTRIES - 1));
    lines.push(
      JSON.stringify({
        time: new Date(entry.at).toISOString(),
        trigger: entry.trigger,
        mode: entry.mode ?? 'update',
        kind: entry.kind,
        reasons: entry.reasons?.slice(0, 3).map((reason) => reason.slice(0, 120)) ?? [],
        tokens: pressure?.tokens ?? null,
        lines: pressure?.lines ?? null,
      })
    );
    await invoke('write_text_file', {
      workspacePath: workspacePath.trim(),
      relativePath: CURATOR_LOG_PATH,
      content: `${lines.join('\n')}\n`,
    });
  } catch {
    // 诊断写入失败不得影响记忆维护
  }
}

/** 显式记忆意图才能冲破整理节流。成功的测试命令不算。 */
function memorySignalBypassesWall(signals: {
  cue: boolean;
  constraint: boolean;
  agentProposal: boolean;
}): boolean {
  return signals.cue || signals.constraint || signals.agentProposal;
}

function noteConsolidationAttempt(
  workspacePath: string,
  currentMd: string | null,
  mode: MemoryCuratorMode,
  outcome: RunOutcome
): void {
  if (mode !== 'consolidate' || currentMd == null) return;
  const key = workspacePath.trim();
  if (outcome.kind === 'updated') consolidationWall.delete(key);
  else if (outcome.kind === 'nochange' || outcome.kind === 'rejected') {
    consolidationWall.set(key, currentMd);
  }
}

function record(
  workspacePath: string,
  trigger: 'turn' | 'compact',
  outcome: { kind: CuratorAuditEntry['kind']; reasons?: string[] },
  mode: MemoryCuratorMode,
  pressure: { tokens: number; lines: number } | null
): void {
  const entry: CuratorAuditEntry = {
    kind: outcome.kind,
    reasons: outcome.reasons,
    at: Date.now(),
    trigger,
    mode,
  };
  lastOutcome.set(workspacePath.trim(), entry);
  if (outcome.kind === 'rejected' || outcome.kind === 'failed') {
    console.warn(
      '[memory-curator] %s 卡点 %s: %s%s',
      workspacePath.trim(),
      trigger,
      outcome.kind,
      outcome.reasons?.length ? ` (${outcome.reasons.join(',')})` : ''
    );
  }
  const key = workspacePath.trim();
  const write = (curatorLogQueue.get(key) ?? Promise.resolve()).then(() =>
    writeCuratorLog(key, entry, pressure)
  );
  trackPending(curatorLogQueue, key, write);
}

function trackPending(queue: Map<string, Promise<void>>, key: string, pending: Promise<void>): void {
  queue.set(key, pending);
  void pending.then(() => {
    if (queue.get(key) === pending) queue.delete(key);
  });
}

function withTimeout<T>(
  task: Promise<T>,
  ms: number,
  onTimeout: () => T,
  owner?: { signal: AbortSignal; onCancel: () => T },
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const finish = (value: T) => {
      cleanup();
      resolve(value);
    };
    const cancel = () => {
      if (owner) finish(owner.onCancel());
    };
    const timer = setTimeout(() => finish(onTimeout()), ms);
    const cleanup = () => {
      clearTimeout(timer);
      owner?.signal.removeEventListener('abort', cancel);
    };
    owner?.signal.addEventListener('abort', cancel, { once: true });
    if (owner?.signal.aborted) cancel();
    task.then(finish, (err) => {
      cleanup();
      reject(err);
    });
  });
}

type RunOutcome = CuratorOutcome | { kind: 'timeout' } | { kind: 'skipped' } | { kind: 'cancelled' };

function isTransientOutcome(outcome: RunOutcome): boolean {
  return outcome.kind === 'failed' || outcome.kind === 'timeout' ||
    (outcome.kind === 'rejected' && outcome.reasons.some((reason) =>
      reason === 'concurrent-change' || reason.startsWith('read-failed:') || reason.startsWith('write-failed:')
    ));
}

async function runCuratorSafe(params: {
  workspacePath: string;
  material: string;
  settings: CompactionSettings;
  trigger: 'turn' | 'compact';
  signals?: ReturnType<typeof detectTurnMemorySignals>;
  abortSignal?: AbortSignal;
  source?: RetrySource;
}): Promise<void> {
  const { material, settings, trigger, signals, abortSignal, source } = params;
  if (abortSignal?.aborted) return;
  const workspacePath = params.workspacePath.trim();
  const previous = curatorQueue.get(workspacePath) ?? Promise.resolve();
  const controller = new AbortController();
  const timeoutMs = trigger === 'compact' ? PRE_COMPACT_TIMEOUT_MS : DELIVERY_TIMEOUT_MS;
  let writeDeadlineMs = trigger === 'compact' ? Date.now() + timeoutMs : undefined;
  let readComplete = false;
  let modelStarted = false;
  let usedDeferred: string[] = [];
  let usedRetryIds: string[] = [];
  let persistRetry = false;
  let currentMd: string | null = null;
  let currentRevision: string | undefined;
  let pressure: ReturnType<typeof getMemoryMdPressure> | null = null;
  let mode: MemoryCuratorMode = 'update';

  // A failed compaction may already have folded this material out of future turns.
  const retryableMaterial = !signals || memorySignalBypassesWall(signals) ? material : '';

  function storeDeferred(chunks: string[]): void {
    const retained = [...new Set(chunks.map((chunk) => chunk.slice(0, DEFERRED_MATERIAL_MAX_CHARS))
      .filter((chunk) => chunk.trim()))].slice(-DEFERRED_MATERIAL_LIMIT);
    if (retained.length) deferredMaterial.set(workspacePath, retained);
  }

  function deferCurrentMaterial(candidate: string): void {
    if (source && candidate.trim()) {
      persistRetry = true;
      return;
    }
    storeDeferred([...(deferredMaterial.get(workspacePath) ?? []), candidate]);
  }

  async function persistCurrentRetry(): Promise<void> {
    if (persistRetry && source && !abortSignal?.aborted &&
        !await updateRetries(workspacePath, { kind: 'defer', source })) {
      storeDeferred([...(deferredMaterial.get(workspacePath) ?? []), retryableMaterial]);
    }
  }

  async function run(): Promise<RunOutcome | undefined> {
    if (controller.signal.aborted) return;
    const deadline = writeDeadlineMs ??= Date.now() + timeoutMs;
    try {
      ({ content: currentMd, revision: currentRevision } = await readMemoryMdSnapshot(workspacePath));
      readComplete = true;
    } catch (err) {
      if (!controller.signal.aborted) deferCurrentMaterial(retryableMaterial);
      throw err;
    }
    if (controller.signal.aborted) return;

    const retry = retryAfter.get(workspacePath);
    if (retry && (retry.currentRevision !== currentRevision || Date.now() >= retry.until)) {
      retryAfter.delete(workspacePath);
    } else if (signals && retry) {
      deferCurrentMaterial(retryableMaterial);
      return;
    }

    const retries = source ? await loadRetries(workspacePath) : [];
    if (controller.signal.aborted) return;
    const recovered = retries.map((retry) => retry.trigger === 'compact'
      ? buildProjectMemoryCompactionMaterial(retry.messages)
      : buildTurnMaterial(takeProjectMemoryTurn(retry.messages)));
    const inMemory = deferredMaterial.get(workspacePath) ?? [];
    const deferred = [...new Set([...inMemory,
      ...recovered.map((chunk) => chunk.slice(0, DEFERRED_MATERIAL_MAX_CHARS)).filter(Boolean)])];
    // Drop ranges whose surviving messages no longer belong to eligible project turns.
    usedRetryIds = retries.map((retry) => retry.id);
    const hasDeferred = deferred.length > 0;
    pressure = getMemoryMdPressure(currentMd);
    if (pressure.overPressure) mode = 'consolidate';

    if (!hasDeferred && signals && !pressure.overPressure && !shouldRunDeliveryCurator(signals)) return;
    if (
      !hasDeferred && signals && pressure.overPressure && currentMd !== null &&
      consolidationWall.get(workspacePath) === currentMd && !memorySignalBypassesWall(signals)
    ) return;
    if (!hasDeferred && !material.trim() && mode === 'update') return { kind: 'skipped' };
    const eligibleMaterial = !signals || pressure.overPressure || shouldRunDeliveryCurator(signals)
      ? material
      : '';
    usedDeferred = inMemory;
    modelStarted = true;
    deferredMaterial.delete(workspacePath);

    return runMemoryCurator({
      workspacePath,
      currentMd,
      currentRevision,
      material: [...new Set([...deferred, eligibleMaterial])].filter(Boolean).join('\n\n'),
      settings,
      lang: settings.lang === 'en' ? 'en' : settings.lang === 'zh-TW' ? 'zh-TW' : 'zh-CN',
      abortSignal: controller.signal,
      writeDeadlineMs: deadline,
      ...(abortSignal ? { cancelableWrite: true } : {}),
      mode,
    });
  }

  const task = previous.then(run);
  const runWithTimeout = () => withTimeout(
    task,
    Math.max(0, (writeDeadlineMs ??= Date.now() + timeoutMs) - Date.now()),
    (): RunOutcome => {
      if (!readComplete || !modelStarted) deferCurrentMaterial(retryableMaterial);
      controller.abort();
      return { kind: 'timeout' };
    },
    abortSignal ? {
      signal: abortSignal,
      onCancel: (): RunOutcome => {
        controller.abort();
        return { kind: 'cancelled' };
      },
    } : undefined,
  );
  // 压缩的等待预算含排队时间。普通交付从真正轮到时开始计时。
  const result = trigger === 'compact' ? runWithTimeout() : previous.then(runWithTimeout);
  const finished = result
    .catch((err): RunOutcome => ({
      kind: 'failed',
      message: err instanceof Error ? err.message : String(err),
    }))
    .then(async (outcome) => {
      if (!outcome) {
        if (persistRetry) await persistCurrentRetry();
        else if (usedRetryIds.length) await updateRetries(workspacePath, { kind: 'complete', ids: usedRetryIds });
        return;
      }
      if (outcome.kind === 'cancelled') {
        // Earlier valid turns remain eligible. A superseded compaction contributes no material.
        if (usedDeferred.length) storeDeferred([...usedDeferred, ...(deferredMaterial.get(workspacePath) ?? [])]);
        return;
      }
      const reasons = outcome.kind === 'failed' ? [outcome.message] :
        outcome.kind === 'rejected' ? outcome.reasons : undefined;
      record(workspacePath, trigger, { kind: outcome.kind, reasons }, mode, pressure);
      if (isTransientOutcome(outcome)) {
        if (modelStarted) {
          retryAfter.set(workspacePath, { currentRevision, until: Date.now() + TRANSIENT_RETRY_DELAY_MS });
          storeDeferred([...usedDeferred, ...(deferredMaterial.get(workspacePath) ?? [])]);
          deferCurrentMaterial(retryableMaterial);
        }
        await persistCurrentRetry();
      } else {
        if (modelStarted) retryAfter.delete(workspacePath);
        noteConsolidationAttempt(workspacePath, currentMd, mode, outcome);
        if (usedRetryIds.length) await updateRetries(workspacePath, { kind: 'complete', ids: usedRetryIds });
      }
    });
  // 即使排队中的压缩先超时，后续任务也必须等更早的交付结束。
  trackPending(curatorQueue, workspacePath, previous.then(() => finished));
  await finished;
}

/**
 * 卡点 1：交付触发（门控）。调用方传「本回合」的消息切片（含本轮 user 消息），
 * 不传全史——否则历史里的旧线索会每回合重复触发。Ask 模式永不触发：它不产生
 * 工作事实，用户约束更多是提问语境，交给压缩前卡点兜底。
 */
export async function runDeliveryCuratorForTurn(params: {
  workspacePath: string;
  sessionId?: string;
  turnMessages: readonly UIMessage[];
  settings: CompactionSettings;
  workMode?: WorkMode;
}): Promise<void> {
  if (params.workMode === 'ask') {
    return;
  }
  const turnMessages = takeProjectMemoryTurn(params.turnMessages);
  if (turnMessages.length === 0) return;
  await runCuratorSafe({
    workspacePath: params.workspacePath,
    material: buildTurnMaterial(turnMessages),
    settings: params.settings,
    trigger: 'turn',
    signals: detectTurnMemorySignals(turnMessages),
    source: retrySource(params.sessionId, 'turn', turnMessages),
  });
}

/** 卡点 1 的 fire-and-forget 包装（sendMessage 收尾处调用，不 await）。 */
export function scheduleDeliveryCuratorForTurn(params: {
  workspacePath: string;
  sessionId?: string;
  turnMessages: readonly UIMessage[];
  settings: CompactionSettings;
  workMode?: WorkMode;
}): void {
  void runDeliveryCuratorForTurn(params).catch(() => undefined);
}

/**
 * 卡点 2：pre-compact 只整理可确认属于项目的折叠问答。在 epoch 重渲染 Bootstrap **之前**
 * await，让 curator 写入的新记忆随本 epoch 立即生效；超时则 abort 在飞会话，
 * 本轮记忆保持压缩前状态（落后一个 epoch，面板状态行显示 timeout）。
 */
export async function runPreCompactCurator(params: {
  workspacePath: string;
  sessionId?: string;
  foldedMessages: readonly UIMessage[];
  settings: CompactionSettings;
  abortSignal?: AbortSignal;
}): Promise<void> {
  if (params.abortSignal?.aborted) return;
  const material = buildProjectMemoryCompactionMaterial(params.foldedMessages);
  if (!material) return;
  await runCuratorSafe({
    workspacePath: params.workspacePath,
    material,
    settings: params.settings,
    trigger: 'compact',
    abortSignal: params.abortSignal,
    source: retrySource(params.sessionId, 'compact', params.foldedMessages),
  });
}
