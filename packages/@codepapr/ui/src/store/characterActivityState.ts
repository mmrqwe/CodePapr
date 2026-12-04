import { redactSecrets } from '@codepapr/core';

export const DEFAULT_CHARACTER_ACTIVITY_INTERVAL_MINUTES = 60;
export const MIN_CHARACTER_ACTIVITY_INTERVAL_MINUTES = 1;
export const MAX_CHARACTER_ACTIVITY_INTERVAL_MINUTES = 24 * 60;
export const CHARACTER_ACTIVITY_MAX_OBJECTIVE_LENGTH = 600;
export const CHARACTER_ACTIVITY_MIN_RESPONSE_TOKENS = 32;
export const CHARACTER_ACTIVITY_SUMMARY_LENGTH = 2_400;
export const CHARACTER_ACTIVITY_JOURNAL_STEPS = 12;
export const CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT = 10_000_000;
export const MIN_CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT = 1;
export const MAX_CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT = Number.MAX_SAFE_INTEGER;
export const CHARACTER_ACTIVITY_OPERATION_TIMEOUT_MS = 120_000;
export const CHARACTER_ACTIVITY_CLAIM_MS = 180_000;
const MAX_LOGS = 8;
const MAX_MEMORY_TOPICS = 16;
const MAX_MEMORY_FINDINGS = 3;
export const MAX_ACTIVITIES = 16;

export type CharacterActivityRunStatus = 'running' | 'succeeded' | 'resting' | 'failed' | 'interrupted';
export type CharacterActivityStatus = CharacterActivityRunStatus | 'paused' | 'scheduled' | 'budget-exhausted';
export type CharacterActivityStopReason = 'allowance' | 'paused' | 'timeout' | 'authorization-changed' | 'interrupted';
export interface CharacterActivityStep {
  kind: 'search' | 'read';
  target?: string;
  status: 'succeeded' | 'failed' | 'interrupted';
  resultCount?: number;
}

export interface CharacterActivityConfig {
  objective: string;
  intervalMinutes: number;
  allowWeb: boolean;
  dailyTokenLimit: number;
}

export interface CharacterActivityChatTarget {
  workspacePath: string;
  sessionId: string;
  createdAt: number;
}

export interface CharacterActivityMemoryUpdate {
  topicId?: string;
  topic: string;
  finding: string;
  interest?: string;
  nextStep?: string;
}

export interface CharacterActivityMemory {
  id: string;
  topic: string;
  interest?: string;
  nextStep?: string;
  updatedAt: number;
  findings: { text: string; recordedAt: number; sources: { url: string; title?: string }[] }[];
}

export interface CharacterActivityLog {
  id: string;
  status: CharacterActivityRunStatus;
  trigger: 'scheduled' | 'manual';
  startedAt: number;
  finishedAt: number | null;
  objective?: string;
  task?: string;
  model?: string;
  modelCalls?: number;
  steps?: CharacterActivityStep[];
  stopReason?: CharacterActivityStopReason;
  summary?: string;
  followUp?: string;
  sources?: { url: string; title?: string }[];
  error?: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number | null;
  chat?: { text: string; target?: CharacterActivityChatTarget; delivered?: boolean };
}

export interface CharacterActivity extends Omit<CharacterActivityConfig, 'dailyTokenLimit'> {
  enabled: boolean;
  status: CharacterActivityStatus;
  nextRunAt: number | null;
  lastRunAt: number | null;
  summary: string | null;
  followUp: string | null;
  logs: CharacterActivityLog[];
  memories?: CharacterActivityMemory[];
  budget: { day: string; usedTokens: number; limitTokens: number };
}

export interface ActivityClaim {
  id: string;
  characterId: string;
  day: string;
  expiresAt: number;
  reservedTokens?: number;
  revoked?: boolean;
  removed?: boolean;
}

export interface ActivityDocument {
  version: 2;
  activities: Record<string, CharacterActivity>;
  claim: ActivityClaim | null;
}

export function dayOf(time: number): string {
  const date = new Date(time);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, '0')).join('-');
}

export function budgetOnDate(budget: CharacterActivity['budget'], now: number): CharacterActivity['budget'] {
  const day = dayOf(now);
  return budget.day === day ? budget : { ...budget, day, usedTokens: 0 };
}

export function remainingTokens(budget: CharacterActivity['budget']): number {
  return Math.max(0, budget.limitTokens - budget.usedTokens);
}

export function newActivity(now: number): CharacterActivity {
  return {
    enabled: false, status: 'paused', objective: '', allowWeb: false,
    intervalMinutes: DEFAULT_CHARACTER_ACTIVITY_INTERVAL_MINUTES,
    nextRunAt: null, lastRunAt: null, summary: null, followUp: null, logs: [],
    budget: { day: dayOf(now), usedTokens: 0, limitTokens: CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT },
  };
}

export function validId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 128 && id.trim() === id
    && !/\p{Cc}/u.test(id) && !Object.hasOwn(Object.prototype, id);
}

export function limitedText(value: unknown, limit: number): string {
  return typeof value === 'string' ? redactSecrets(value).trim().slice(0, limit) : '';
}

export function normalizeSources(value: unknown): { url: string; title?: string }[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 4).flatMap((entry) => {
    if (!entry || typeof entry.url !== 'string' || entry.url.length > 1_024) return [];
    try {
      const url = new URL(entry.url);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || redactSecrets(url.href) !== url.href) return [];
      const title = limitedText(entry.title, 120);
      return [{ url: url.href, ...(title ? { title } : {}) }];
    } catch {
      return [];
    }
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid activity data');
  return value as Record<string, unknown>;
}

function timeOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value < 8.64e15
    ? value : null;
}

export function normalizeMemoryUpdate(raw: unknown): CharacterActivityMemoryUpdate | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as Partial<CharacterActivityMemoryUpdate>;
  const topic = limitedText(value.topic, 100);
  const finding = limitedText(value.finding, 320);
  if (!topic || !finding) return undefined;
  const interest = limitedText(value.interest, 180);
  const nextStep = limitedText(value.nextStep, 180);
  return { topic, finding, ...(validId(value.topicId) ? { topicId: value.topicId } : {}),
    ...(interest ? { interest } : {}), ...(nextStep ? { nextStep } : {}) };
}

function memorySources(sources: unknown): CharacterActivityMemory['findings'][number]['sources'] {
  return normalizeSources(sources).filter(({ url }) => url.length <= 512).slice(0, 2);
}

function readMemories(raw: unknown): CharacterActivityMemory[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_MEMORY_TOPICS).flatMap((entry): CharacterActivityMemory[] => {
    if (!entry || !validId(entry.id) || !Array.isArray(entry.findings)) return [];
    const topic = limitedText(entry.topic, 100);
    const updatedAt = timeOrNull(entry.updatedAt);
    if (!topic || updatedAt === null) return [];
    const findings = entry.findings.slice(0, MAX_MEMORY_FINDINGS).flatMap((finding: unknown) => {
      if (!finding || typeof finding !== 'object') return [];
      const value = finding as Partial<CharacterActivityMemory['findings'][number]>;
      const text = limitedText(value.text, 320);
      const recordedAt = timeOrNull(value.recordedAt);
      return text && recordedAt !== null ? [{ text, recordedAt, sources: memorySources(value.sources) }] : [];
    });
    return findings.length ? [{ id: entry.id, topic, updatedAt, findings,
      interest: limitedText(entry.interest, 180) || undefined, nextStep: limitedText(entry.nextStep, 180) || undefined }] : [];
  });
}

export function memoryTextKey(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

export function updateActivityMemory(
  memories: readonly CharacterActivityMemory[], update: CharacterActivityMemoryUpdate, id: string, now: number,
  sources: CharacterActivityLog['sources'],
): { memories: CharacterActivityMemory[]; isNewFinding: boolean } {
  const previous = memories.find((entry) => entry.id === update.topicId)
    ?? memories.find((entry) => memoryTextKey(entry.topic) === memoryTextKey(update.topic));
  const isNewFinding = !previous?.findings.some((entry) => memoryTextKey(entry.text) === memoryTextKey(update.finding));
  const nextStep = update.nextStep ?? previous?.nextStep;
  if (previous && !isNewFinding && nextStep === previous.nextStep) return { memories: [...memories], isNewFinding };
  const next: CharacterActivityMemory = {
    id: previous?.id ?? id,
    topic: previous?.topic ?? update.topic,
    interest: previous && isNewFinding ? update.interest ?? previous.interest : previous?.interest,
    nextStep,
    updatedAt: now,
    findings: isNewFinding
      ? [{ text: update.finding, recordedAt: now, sources: memorySources(sources) }, ...(previous?.findings ?? [])].slice(0, MAX_MEMORY_FINDINGS)
      : previous?.findings ?? [],
  };
  return { memories: [next, ...memories.filter((entry) => entry.id !== next.id)].slice(0, MAX_MEMORY_TOPICS), isNewFinding };
}

export function validTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function validDailyTokenLimit(value: unknown): value is number {
  return validTokenCount(value) && value >= MIN_CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT;
}

export function configuredActivityCount(document: ActivityDocument): number {
  return Object.keys(document.activities).length - (document.claim?.removed ? 1 : 0);
}

const RUN_STATES: readonly CharacterActivityRunStatus[] = ['running', 'succeeded', 'resting', 'failed', 'interrupted'];
const STATES: readonly CharacterActivityStatus[] = [...RUN_STATES, 'paused', 'scheduled', 'budget-exhausted'];
const STOP_REASONS: readonly CharacterActivityStopReason[] = ['allowance', 'paused', 'timeout', 'authorization-changed', 'interrupted'];

export function normalizeActivitySteps(raw: unknown): CharacterActivityStep[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(-CHARACTER_ACTIVITY_JOURNAL_STEPS).flatMap((entry): CharacterActivityStep[] => {
    if (!entry || (entry.kind !== 'search' && entry.kind !== 'read') ||
        !['succeeded', 'failed', 'interrupted'].includes(entry.status)) return [];
    return [{ kind: entry.kind, target: limitedText(entry.target, 240) || undefined, status: entry.status,
      resultCount: validTokenCount(entry.resultCount) ? entry.resultCount : undefined }];
  });
}

function readLog(raw: unknown): CharacterActivityLog {
  const log = asRecord(raw);
  const startedAt = timeOrNull(log.startedAt);
  if (!validId(log.id) || startedAt === null
    || !RUN_STATES.includes(log.status as CharacterActivityRunStatus)
    || (log.trigger !== 'scheduled' && log.trigger !== 'manual')) throw new Error('Invalid activity history');
  const chat = log.chat as CharacterActivityLog['chat'];
  const text = limitedText(chat?.text, 700);
  const target = chat?.target;
  const validTarget = target && typeof target.workspacePath === 'string' && target.workspacePath.trim()
    && target.workspacePath.length <= 4_096 && validId(target.sessionId) && timeOrNull(target.createdAt) !== null;
  return {
    id: log.id, startedAt, status: log.status as CharacterActivityRunStatus, trigger: log.trigger,
    finishedAt: timeOrNull(log.finishedAt),
    objective: limitedText(log.objective, CHARACTER_ACTIVITY_MAX_OBJECTIVE_LENGTH) || undefined,
    task: limitedText(log.task, 160) || undefined,
    model: limitedText(log.model, 160) || undefined,
    modelCalls: validTokenCount(log.modelCalls) ? log.modelCalls : undefined,
    steps: normalizeActivitySteps(log.steps),
    stopReason: STOP_REASONS.includes(log.stopReason as CharacterActivityStopReason)
      ? log.stopReason as CharacterActivityStopReason : undefined,
    summary: limitedText(log.summary, CHARACTER_ACTIVITY_SUMMARY_LENGTH) || undefined,
    followUp: limitedText(log.followUp, 300) || undefined,
    sources: normalizeSources(log.sources), error: limitedText(log.error, 160) || undefined,
    inputTokens: validTokenCount(log.inputTokens) ? log.inputTokens : undefined,
    outputTokens: validTokenCount(log.outputTokens) ? log.outputTokens : undefined,
    costUsd: typeof log.costUsd === 'number' && Number.isFinite(log.costUsd) && log.costUsd >= 0 ? log.costUsd : null,
    ...(text && log.status === 'succeeded' ? { chat: { text, ...(validTarget ? { target } : {}), delivered: chat?.delivered === true } } : {}),
  };
}

function readActivity(raw: unknown, legacy: boolean): CharacterActivity {
  const value = asRecord(raw);
  const budget = asRecord(value.budget);
  const objective = limitedText(value.objective, CHARACTER_ACTIVITY_MAX_OBJECTIVE_LENGTH);
  const interval = value.intervalMinutes;
  const nextRunAt = timeOrNull(value.nextRunAt);
  const limit = legacy ? CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT : budget.limitTokens;
  const lastRunAt = timeOrNull(value.lastRunAt);
  if (typeof value.enabled !== 'boolean' || !validTokenCount(interval)
    || interval < MIN_CHARACTER_ACTIVITY_INTERVAL_MINUTES || interval > MAX_CHARACTER_ACTIVITY_INTERVAL_MINUTES
    || (value.enabled && nextRunAt === null)
    || !STATES.includes(value.status as CharacterActivityStatus)
    || !Array.isArray(value.logs) || value.logs.length > MAX_LOGS
    || typeof budget.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(budget.day)
    || !validTokenCount(budget.usedTokens) || !validDailyTokenLimit(limit)) throw new Error('Invalid character activity');
  const updatedBudget = { day: budget.day, usedTokens: budget.usedTokens, limitTokens: limit };
  const memories = readMemories(value.memories);
  const resumesAfterUpgrade = value.enabled && value.status === 'budget-exhausted'
    && remainingTokens(updatedBudget) > 0;
  return {
    enabled: value.enabled, status: resumesAfterUpgrade ? 'scheduled' : value.status as CharacterActivityStatus,
    objective, intervalMinutes: interval, allowWeb: value.allowWeb === true,
    nextRunAt: resumesAfterUpgrade && nextRunAt !== null
      ? Math.min(nextRunAt, (lastRunAt ?? Date.now()) + interval * 60_000) : nextRunAt,
    lastRunAt,
    summary: limitedText(value.summary, CHARACTER_ACTIVITY_SUMMARY_LENGTH) || null,
    followUp: limitedText(value.followUp, 300) || null,
    logs: value.logs.map(readLog),
    ...(memories.length ? { memories } : {}),
    budget: updatedBudget,
  };
}

export function readActivityDocument(json: string | null): ActivityDocument {
  if (json === null) return { version: 2, activities: {}, claim: null };
  const parsed = asRecord(JSON.parse(json));
  if (parsed.version !== 1 && parsed.version !== 2) throw new Error('Unrecognized activity state version');
  const entries = Object.entries(asRecord(parsed.activities));
  if (entries.length > MAX_ACTIVITIES + 1 || entries.some(([id]) => !validId(id))) throw new Error('Invalid activity keys');
  const activities = Object.fromEntries(entries.map(([id, activity]) => [id, readActivity(activity, parsed.version === 1)]));
  if (parsed.claim === null) {
    if (entries.length > MAX_ACTIVITIES) throw new Error('Invalid activity keys');
    return { version: 2, activities, claim: null };
  }
  const claim = asRecord(parsed.claim);
  const expiresAt = timeOrNull(claim.expiresAt);
  const reserved = claim.reservedTokens;
  const removed = claim.removed === true;
  if (!validId(claim.id) || !validId(claim.characterId) || expiresAt === null
    || (reserved !== undefined && !validTokenCount(reserved))
    || typeof claim.day !== 'string' || !activities[claim.characterId]?.logs.some((log) =>
      log.id === claim.id && log.status === 'running' && expiresAt - log.startedAt >= CHARACTER_ACTIVITY_CLAIM_MS)) {
    throw new Error('Invalid activity claim');
  }
  if ((entries.length > MAX_ACTIVITIES && !removed)
    || (removed && (claim.revoked !== true || activities[claim.characterId].enabled))) {
    throw new Error('Invalid removed activity claim');
  }
  return { version: 2, activities, claim: {
    id: claim.id, characterId: claim.characterId, day: claim.day, expiresAt,
    ...(reserved === undefined ? {} : { reservedTokens: reserved }),
    revoked: claim.revoked === true,
    ...(removed ? { removed: true } : {}),
  } };
}

export function withLog(activity: CharacterActivity, log: CharacterActivityLog): CharacterActivity {
  return { ...activity, logs: [log, ...activity.logs.filter((existing) => existing.id !== log.id)].slice(0, MAX_LOGS) };
}
