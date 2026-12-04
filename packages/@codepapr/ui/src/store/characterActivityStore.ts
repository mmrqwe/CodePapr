import { invoke } from '@tauri-apps/api/core';
import { generateUUID } from '@codepapr/common';
import { create } from 'zustand';
import { activeActivityChat, postActivityMessage, sameActivityChat } from '../utils/characterActivityChat';
import { runCharacterActivity, type CharacterActivityAccounting, type CharacterActivityResult } from '../utils/characterActivityRunner';
import { loadCharactersState } from '../utils/characterStorage';
import type { CharacterProfile } from '../utils/characterTypes';
import { useAgentStore } from './agentStore';
import { getCharacterById, useCharactersStore } from './charactersStore';
import {
  CHARACTER_ACTIVITY_CLAIM_MS,
  CHARACTER_ACTIVITY_JOURNAL_STEPS,
  CHARACTER_ACTIVITY_MAX_OBJECTIVE_LENGTH,
  CHARACTER_ACTIVITY_MIN_RESPONSE_TOKENS,
  CHARACTER_ACTIVITY_SUMMARY_LENGTH,
  MAX_ACTIVITIES,
  MAX_CHARACTER_ACTIVITY_INTERVAL_MINUTES,
  MIN_CHARACTER_ACTIVITY_INTERVAL_MINUTES,
  budgetOnDate,
  configuredActivityCount,
  limitedText,
  memoryTextKey,
  newActivity,
  normalizeActivitySteps,
  normalizeSources,
  readActivityDocument,
  remainingTokens,
  updateActivityMemory,
  validId,
  validDailyTokenLimit,
  validTokenCount,
  withLog,
  type ActivityClaim,
  type ActivityDocument,
  type CharacterActivity,
  type CharacterActivityConfig,
  type CharacterActivityLog,
  type CharacterActivityMemory,
  type CharacterActivityStep,
} from './characterActivityState';

export {
  CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT, CHARACTER_ACTIVITY_MAX_OBJECTIVE_LENGTH,
  DEFAULT_CHARACTER_ACTIVITY_INTERVAL_MINUTES, MAX_CHARACTER_ACTIVITY_INTERVAL_MINUTES,
  MIN_CHARACTER_ACTIVITY_INTERVAL_MINUTES, MIN_CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT,
  MAX_CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT,
} from './characterActivityState';
export type { CharacterActivity, CharacterActivityConfig, CharacterActivityLog, CharacterActivityStatus } from './characterActivityState';

const TICK_MS = 30_000;
const IPC_TIMEOUT_MS = 8_000;
const MINUTE_MS = 60_000;
const CONFLICT = 'character-activity-conflict';

interface ActivityStore {
  activities: Record<string, CharacterActivity>;
  liveRun: (RunTrace & { id: string }) | null;
  loaded: boolean;
  error: string | null;
  initialize(): Promise<void>;
  configure(id: string, patch: Partial<CharacterActivityConfig>): Promise<void>;
  start(id: string): Promise<void>;
  pause(id: string): Promise<void>;
  runNow(id: string): Promise<void>;
  clearHistory(id: string): Promise<void>;
  forgetMemory(id: string, memoryId: string): Promise<void>;
  tick(): Promise<void>;
}

interface LocalRun {
  controller: AbortController;
  characterId?: string;
  claim?: ActivityClaim;
  allowWeb?: boolean;
  done?: Promise<void>;
}

let stateQueue = Promise.resolve();
let localRun: LocalRun | undefined;
let shuttingDown = false;
let ticking = false;
let delivering = false;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : 'Character activity failed';
}

function queue<T>(task: () => Promise<T>): Promise<T> {
  const job = stateQueue.then(task);
  stateQueue = job.then(() => undefined, () => undefined);
  return job;
}

async function waitForStorage<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Character activity storage timed out')), IPC_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function timedIpc<T>(method: string, args?: Record<string, unknown>): Promise<T> {
  return waitForStorage(invoke<T>(method, args));
}

function publish(document: ActivityDocument): void {
  const now = Date.now();
  const activities = Object.fromEntries(Object.entries(document.activities).map(([id, activity]) => {
    const budget = budgetOnDate(activity.budget, now);
    const claim = document.claim;
    const pendingTokens = claim?.characterId === id && claim.day === budget.day && claim.expiresAt > now
      ? claim.reservedTokens ?? 0 : 0;
    return [id, { ...activity, budget: { ...budget, usedTokens: Math.max(0, budget.usedTokens - pendingTokens) } }];
  }));
  useCharacterActivityStore.setState({ activities, loaded: true, error: null });
}

async function reload(): Promise<{ document: ActivityDocument; revision: number }> {
  const { activityJson, revision } = await timedIpc<{ activityJson: string | null; revision: number }>('load_character_activity');
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('Invalid activity storage revision');
  const document = readActivityDocument(activityJson);
  publish(document);
  return { document, revision };
}

async function transact<T>(
  plan: (before: ActivityDocument) => ActivityChange<T> | Promise<ActivityChange<T>>,
  attempts = 3,
): Promise<T | undefined> {
  return queue(async () => {
    for (let index = 0; index < attempts; index += 1) {
      const before = await reload();
      const next = await plan(before.document);
      if (!next || next.document === before.document) return next?.value;
      try {
        const { revision } = await timedIpc<{ revision: number }>('save_character_activity', {
          activityJson: JSON.stringify(next.document), expectedRevision: before.revision,
        });
        if (!Number.isSafeInteger(revision) || revision <= before.revision) throw new Error('Activity storage did not confirm the save');
        publish(next.document);
        return next.value;
      } catch (error) {
        const message = errorMessage(error);
        if (message !== CONFLICT && !message.endsWith(`: ${CONFLICT}`)) throw error;
      }
    }
    await reload();
    if (attempts > 1) throw new Error('Character activities changed in another instance');
    return undefined;
  });
}

type ActivityChange<T> = { document: ActivityDocument; value: T } | null;

function withActivity(document: ActivityDocument, id: string, activity: CharacterActivity): ActivityDocument {
  return { ...document, activities: { ...document.activities, [id]: activity } };
}

function withoutActivity(document: ActivityDocument, id: string): ActivityDocument {
  const activities = { ...document.activities };
  delete activities[id];
  return { ...document, activities, claim: document.claim?.characterId === id ? null : document.claim };
}

function withdrawActivity(document: ActivityDocument, id: string, now: number): ActivityDocument {
  const activity = document.activities[id];
  if (!activity) return document;
  const claim = document.claim;
  if (claim?.characterId !== id || claim.expiresAt <= now) return withoutActivity(document, id);
  if (claim.removed) return document;
  // Preserve only the execution claim until the former owner settles or the
  // lease expires. The deleted role no longer holds history or a config slot.
  return withActivity({ ...document, claim: { ...claim, revoked: true, removed: true } }, id, {
    ...newActivity(now), logs: activity.logs.filter((log) => log.id === claim.id),
  });
}

function reconcileActivityRoles(
  document: ActivityDocument, roles: ReadonlyMap<string, CharacterProfile>, now: number,
): ActivityDocument {
  let updated = finishExpiredClaim(document, now);
  for (const id of Object.keys(updated.activities)) {
    if (!roles.has(id)) updated = withdrawActivity(updated, id, now);
  }
  return updated;
}

function nextLocalDay(now: number): number {
  return new Date(now).setHours(24, 0, 0, 0);
}

function revokeClaim(document: ActivityDocument, id: string): ActivityDocument {
  if (document.claim?.characterId !== id) return document;
  return { ...document, claim: { ...document.claim, revoked: true } };
}

function featureEnabled(): boolean {
  return !shuttingDown && useAgentStore.getState().settings.experimentalCharacters === true;
}

async function loadRoles(): Promise<Map<string, CharacterProfile>> {
  const { characters } = await waitForStorage(loadCharactersState({ requireComplete: true }));
  return new Map(characters.map((character) => [character.id, character]));
}

function abortLocal(id: string, message: string): void {
  if (localRun && (!localRun.characterId || localRun.characterId === id)) {
    localRun.controller.abort(new DOMException(message, 'AbortError'));
  }
}

function reported(work: () => Promise<void>): Promise<void> {
  return work().catch((error) => {
    useCharacterActivityStore.setState({ error: limitedText(errorMessage(error), 160) });
    throw error;
  });
}

function finishExpiredClaim(document: ActivityDocument, now: number): ActivityDocument {
  const claim = document.claim;
  if (!claim || claim.expiresAt > now) return document;
  if (claim.removed) return withoutActivity(document, claim.characterId);
  const activity = document.activities[claim.characterId];
  const log = activity?.logs.find((item) => item.id === claim.id);
  const cleared = { ...document, claim: null };
  if (!activity || !log) return cleared;
  return withActivity(cleared, claim.characterId, withLog({
    ...activity, status: activity.enabled ? 'interrupted' : 'paused', lastRunAt: now,
    nextRunAt: activity.enabled ? now + activity.intervalMinutes * MINUTE_MS : null,
  }, { ...log, status: 'interrupted', finishedAt: now, stopReason: 'interrupted' }));
}

async function claimRun(
  run: LocalRun, id?: string,
): Promise<ActivityClaim | undefined> {
  const result = await transact(async (before) => {
    if (!featureEnabled() || run.controller.signal.aborted) return null;
    const roles = await loadRoles();
    const now = Date.now();
    let document = reconcileActivityRoles(before, roles, now);
    const done = () => ({ document, value: null });
    if (!featureEnabled() || run.controller.signal.aborted) return done();
    if (document.claim) {
      if (id) throw new Error('Another character activity is running');
      return done();
    }
    const activities = id
      ? [[id, document.activities[id]] as const]
      : Object.entries(document.activities).filter(([, activity]) => activity.enabled && (activity.nextRunAt ?? Infinity) <= now)
        .sort(([, a], [, b]) => a.nextRunAt! - b.nextRunAt!);
    for (const [characterId, activity] of activities) {
      if (!activity?.enabled || !roles.has(characterId)) {
        if (id) throw new Error('Start this character activity before running it');
        continue;
      }
      const budget = budgetOnDate(activity.budget, now);
      if (!remainingTokens(budget)) {
        document = withActivity(document, characterId, {
          ...activity, budget, status: 'budget-exhausted', nextRunAt: nextLocalDay(now),
        });
        continue;
      }
      const claim = { id: generateUUID(), characterId, day: budget.day, expiresAt: now + CHARACTER_ACTIVITY_CLAIM_MS, reservedTokens: 0 };
      run.characterId = characterId;
      run.allowWeb = activity.allowWeb;
      const log: CharacterActivityLog = { id: claim.id, trigger: id ? 'manual' : 'scheduled', status: 'running',
        startedAt: now, finishedAt: null, objective: activity.objective || undefined };
      return {
        document: withActivity({ ...document, claim }, characterId, withLog({
          ...activity, status: 'running', nextRunAt: now + activity.intervalMinutes * MINUTE_MS,
          budget,
        }, log)),
        value: claim,
      };
    }
    return done();
  }, 1);
  if (!result && id) throw new Error('The activity is unavailable or has reached its daily budget');
  return result ?? undefined;
}

function accountForRun(run: LocalRun, id: string): CharacterActivityAccounting {
  const signal = run.controller.signal;
  const lostClaim = () => new DOMException('Character activity claim is no longer active', 'AbortError');

  function withActiveClaim<T>(plan: (document: ActivityDocument, claim: ActivityClaim, activity: CharacterActivity, now: number) => ActivityChange<T>) {
    return transact((document) => {
      signal.throwIfAborted();
      const claim = document.claim;
      const now = Date.now();
      if (!featureEnabled() || claim?.id !== id || claim.revoked || claim.expiresAt <= now
        || !document.activities[claim.characterId]?.enabled) throw lostClaim();
      return plan(document, { ...claim, expiresAt: Math.max(claim.expiresAt, now + CHARACTER_ACTIVITY_CLAIM_MS) },
        document.activities[claim.characterId], now);
    });
  }

  return {
    reserve: async (inputTokens, requestedOutput, leaveTokens) => {
      const result = await withActiveClaim((document, claim, activity, now) => {
        if (claim.reservedTokens) throw new Error('Previous character activity model call is still reserved');
        const budget = budgetOnDate(activity.budget, now);
        const remaining = remainingTokens(budget);
        const outputTokens = Math.min(requestedOutput, remaining - inputTokens - leaveTokens);
        const reserve = outputTokens >= CHARACTER_ACTIVITY_MIN_RESPONSE_TOKENS ? inputTokens + outputTokens : 0;
        return {
          document: withActivity({ ...document, claim: { ...claim, day: budget.day, reservedTokens: reserve } },
            claim.characterId, { ...activity, budget: { ...budget, usedTokens: budget.usedTokens + reserve } }),
          value: { outputTokens: reserve ? outputTokens : 0, remaining },
        };
      });
      if (!result) throw lostClaim();
      return result;
    },
    settle: async (totalTokens) => {
      const result = await transact((document) => {
        const claim = document.claim;
        if (claim?.id !== id || claim.removed || !claim.reservedTokens) throw lostClaim();
        const activity = document.activities[claim.characterId];
        let budget = activity.budget;
        if (budget.day === claim.day && validTokenCount(totalTokens)) {
          const priorUsage = Math.max(0, budget.usedTokens - claim.reservedTokens);
          budget = { ...budget, usedTokens: priorUsage + Math.min(totalTokens, Number.MAX_SAFE_INTEGER - priorUsage) };
        }
        budget = budgetOnDate(budget, Date.now());
        return { document: withActivity({ ...document, claim: { ...claim, reservedTokens: 0 } },
          claim.characterId, { ...activity, budget }), value: remainingTokens(budget) };
      });
      if (result === undefined) throw lostClaim();
      return result;
    },
    renew: async () => { await withActiveClaim((document, claim) => ({ document: { ...document, claim }, value: undefined })); },
  };
}

interface RunOutcome {
  result?: CharacterActivityResult;
  interrupted?: boolean;
  timedOut?: boolean;
  error?: string;
}

interface RunTrace {
  objective?: string;
  model?: string;
  modelCalls: number;
  steps: CharacterActivityStep[];
  activeStep?: Omit<CharacterActivityStep, 'status'>;
  sources?: CharacterActivityLog['sources'];
}

async function finishRun(claim: ActivityClaim, outcome: RunOutcome, roleExists: boolean, trace: RunTrace): Promise<void> {
  await transact((document) => {
    if (document.claim?.id !== claim.id) return null;
    if (document.claim.removed) return { document: withoutActivity(document, claim.characterId), value: undefined };
    const now = Date.now();
    const activity = document.activities[claim.characterId];
    const pending = activity?.logs.find((item) => item.id === claim.id);
    const cleared = { ...document, claim: null };
    if (!activity || !pending) return { document: cleared, value: undefined };
    const enabled = activity.enabled;
    const active = enabled && roleExists && featureEnabled() && !document.claim.revoked && now < document.claim.expiresAt;
    const result = active ? outcome.result : undefined;
    const status = result ? result.status === 'completed' ? 'succeeded' : result.status
      : outcome.interrupted || !active ? 'interrupted' : 'failed';
    const stopReason = result || status !== 'interrupted' ? result?.stopReason
      : !enabled ? 'paused'
      : document.claim.revoked || !featureEnabled() ? 'authorization-changed'
      : outcome.timedOut ? 'timeout' : 'interrupted';
    const usage = outcome.result?.usage;
    const budget = budgetOnDate(activity.budget, now);
    const summary = limitedText(result?.summary, CHARACTER_ACTIVITY_SUMMARY_LENGTH);
    const memories = status === 'succeeded' && result?.memoryUpdate
      ? updateActivityMemory(activity.memories ?? [], result.memoryUpdate, pending.id, now, result.sources)
      : undefined;
    const candidate = status === 'succeeded' && memories?.isNewFinding !== false ? limitedText(result?.chatMessage, 700) : '';
    const chatKey = memoryTextKey(candidate);
    const chatText = chatKey && !activity.logs.some((entry) => entry.chat && memoryTextKey(entry.chat.text) === chatKey)
      ? candidate : '';
    const followUp = limitedText(result?.followUp, 300);
    const hasOutcome = result && result.status !== 'interrupted';
    const steps = trace.activeStep ? [...trace.steps, { ...trace.activeStep, status: 'interrupted' }] : trace.steps;
    const exhausted = !remainingTokens(budget);
    return { document: withActivity(cleared, claim.characterId, withLog({
      ...activity, enabled, status: enabled ? exhausted ? 'budget-exhausted' : status : 'paused', lastRunAt: now, budget,
      nextRunAt: enabled ? exhausted ? nextLocalDay(now) : now + activity.intervalMinutes * MINUTE_MS : null,
      summary: hasOutcome ? summary || null : activity.summary,
      followUp: hasOutcome ? followUp || null : activity.followUp,
      memories: memories?.memories ?? activity.memories,
    }, {
      ...pending, status, finishedAt: now, summary: summary || undefined, followUp: followUp || undefined,
      objective: trace.objective ?? pending.objective,
      task: limitedText(result?.task, 160) || undefined,
      model: limitedText(trace.model, 160) || undefined,
      modelCalls: trace.modelCalls,
      steps: normalizeActivitySteps(steps), stopReason,
      sources: normalizeSources(result?.sources.length ? result.sources : trace.sources),
      error: status === 'failed' ? outcome.error : undefined,
      inputTokens: usage?.inputTokens, outputTokens: usage?.outputTokens, costUsd: result?.costUsd,
      chat: chatText ? { text: chatText } : undefined,
    })), value: undefined };
  });
}

function latestChatReport(activity: CharacterActivity | undefined): CharacterActivityLog | undefined {
  return activity?.enabled ? activity.logs.find((entry) => entry.chat) : undefined;
}

async function deliverActivityMessage(): Promise<void> {
  if (!featureEnabled() || delivering) return;
  const active = activeActivityChat();
  if (!active) return;
  const { characterId, target } = active;
  const character = getCharacterById(characterId);
  const latest = latestChatReport(useCharacterActivityStore.getState().activities[characterId]);
  if (!character || !latest?.chat || latest.chat.delivered
    || (latest.chat.target && !sameActivityChat(latest.chat.target, target))) return;

  delivering = true;
  try {
    const report = await transact((document) => {
      const current = activeActivityChat();
      const activity = document.activities[characterId];
      const entry = latestChatReport(activity);
      if (!current || current.characterId !== characterId || !sameActivityChat(current.target, target)
        || !entry?.chat || entry.chat.delivered) return null;
      if (entry.chat.target) {
        return sameActivityChat(entry.chat.target, target) ? { document, value: entry } : null;
      }
      const claimed = { ...entry, chat: { ...entry.chat, target } };
      return {
        document: withActivity(document, characterId, {
          ...activity, logs: activity.logs.map((log) => log.id === claimed.id ? claimed : log),
        }),
        value: claimed,
      };
    });
    if (!report?.chat || !featureEnabled() || !getCharacterById(characterId)
      || latestChatReport(useCharacterActivityStore.getState().activities[characterId])?.id !== report.id
      || !await postActivityMessage(target, character, report.id, report.chat.text)) return;
    await transact((document) => {
      const activity = document.activities[characterId];
      const entry = activity?.logs.find((item) => item.id === report.id);
      const chat = entry?.chat;
      if (!chat?.target || chat.delivered || !sameActivityChat(chat.target, target)) return null;
      return {
        document: withActivity(document, characterId, {
          ...activity,
          logs: activity.logs.map((log) => log.id === report.id ? { ...log, chat: { ...chat, delivered: true } } : log),
        }),
        value: undefined,
      };
    });
  } finally {
    delivering = false;
  }
}

function checkActivityMessages(): void {
  void deliverActivityMessage().catch((error) => console.warn('Failed to deliver character activity message:', error));
}

async function runUntilCancelled(run: LocalRun, work: () => Promise<CharacterActivityResult>): Promise<CharacterActivityResult> {
  const { signal } = run.controller;
  signal.throwIfAborted();
  let rejectAbort: () => void = () => undefined;
  const cancelled = new Promise<never>((_, reject) => {
    rejectAbort = () => reject(signal.reason);
    signal.addEventListener('abort', rejectAbort, { once: true });
  });
  try {
    return await Promise.race([work(), cancelled]);
  } finally {
    signal.removeEventListener('abort', rejectAbort);
  }
}

async function performRun(run: LocalRun, id?: string): Promise<void> {
  if (!featureEnabled() || run.controller.signal.aborted) return;
  const claim = await claimRun(run, id);
  if (!claim) return;
  run.claim = claim;
  let outcome: RunOutcome = { interrupted: true };
  const trace: RunTrace = { modelCalls: 0, steps: [] };
  let character: CharacterProfile | undefined;
  let activity: CharacterActivity | undefined;
  if (featureEnabled() && !run.controller.signal.aborted) {
    try {
      // Another window can revoke the claim or delete the role after the save
      // commits, while its receipt is still in transit.
      character = (await loadRoles()).get(claim.characterId);
      const { document } = await queue(reload);
      if (document.claim?.id === claim.id && !document.claim.revoked && document.claim.expiresAt > Date.now()) {
        activity = document.activities[claim.characterId];
      }
    } catch (error) {
      outcome = { error: limitedText(errorMessage(error), 160) };
    }
  }
  if (character && activity?.enabled && featureEnabled() && !run.controller.signal.aborted) {
    const { objective, allowWeb } = activity;
    trace.objective = objective || undefined;
    run.allowWeb = allowWeb;
    const history = activity.logs.flatMap((log) => (log.status === 'succeeded' || log.status === 'resting')
      && log.summary && log.finishedAt !== null
      ? [{ summary: log.summary, completedAt: log.finishedAt, followUp: log.followUp }] : []).slice(0, 3).reverse();
    try {
      const result = await runUntilCancelled(run, () => runCharacterActivity({
        character, settings: useAgentStore.getState().settings, history, memories: activity.memories,
        lastSharedMessage: activity.logs.find((entry) => entry.chat?.delivered)?.chat?.text,
        objective, allowWeb, signal: run.controller.signal,
        remainingDailyTokens: remainingTokens(budgetOnDate(activity.budget, Date.now())),
        accounting: accountForRun(run, claim.id),
        onProgress: (event) => {
          if (localRun !== run) return;
          if (event.kind === 'model') {
            trace.model = event.model;
            trace.modelCalls++;
          } else if (event.kind === 'web-start') {
            trace.activeStep = event.step;
          } else {
            trace.activeStep = undefined;
            trace.steps.push(event.step);
            if (trace.steps.length > CHARACTER_ACTIVITY_JOURNAL_STEPS) trace.steps.shift();
            trace.sources = event.sources ?? trace.sources;
          }
          useCharacterActivityStore.setState({ liveRun: { ...trace, id: claim.id, steps: [...trace.steps] } });
        },
      }));
      outcome = run.controller.signal.aborted ? { interrupted: true } : { result };
    } catch (error) {
      const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
      const interrupted = timedOut || run.controller.signal.aborted || (error instanceof DOMException && error.name === 'AbortError');
      outcome = { interrupted, timedOut, error: limitedText(errorMessage(error), 160) };
    }
  }
  const roleExists = outcome.result ? await loadRoles().then((fresh) => fresh.has(claim.characterId), () => false) : true;
  const finalOutcome = run.controller.signal.aborted && outcome.result ? { interrupted: true } : outcome;
  await finishRun(claim, finalOutcome, roleExists, trace);
  checkActivityMessages();
  if (id && outcome.error && !outcome.interrupted) throw new Error(outcome.error);
}

function requestRun(id?: string): Promise<void> {
  if (!featureEnabled()) return id ? Promise.reject(new Error('Character activities are disabled')) : Promise.resolve();
  if (localRun) return id ? Promise.reject(new Error('Another character activity is running')) : Promise.resolve();
  const run: LocalRun = { controller: new AbortController(), characterId: id };
  localRun = run;
  run.done = performRun(run, id).finally(() => {
    if (localRun !== run) return;
    localRun = undefined;
    useCharacterActivityStore.setState({ liveRun: null });
  });
  return run.done;
}

function configureActivity(id: string, patch: Partial<CharacterActivityConfig>): Promise<void> {
  return reported(async () => {
    if (!validId(id)) throw new Error('Invalid character');
    if (patch.allowWeb === false && localRun?.allowWeb !== false) abortLocal(id, 'Web permission removed');
    await transact(async (before) => {
      const roles = await loadRoles();
      if (!roles.has(id)) throw new Error('Character is unavailable');
      const now = Date.now();
      const document = reconcileActivityRoles(before, roles, now);
      if (document.claim?.removed && document.claim.characterId === id) throw new Error('Previous activity is still stopping');
      const existing = document.activities[id];
      if (!existing && configuredActivityCount(document) >= MAX_ACTIVITIES) throw new Error('Too many character activities');
      const current = existing ?? newActivity(now);
      const objective = patch.objective ?? current.objective;
      const interval = patch.intervalMinutes ?? current.intervalMinutes;
      const allowWeb = patch.allowWeb ?? current.allowWeb;
      const limitTokens = patch.dailyTokenLimit ?? current.budget.limitTokens;
      if (typeof objective !== 'string' || objective.length > CHARACTER_ACTIVITY_MAX_OBJECTIVE_LENGTH
        || !Number.isInteger(interval) || interval < MIN_CHARACTER_ACTIVITY_INTERVAL_MINUTES || interval > MAX_CHARACTER_ACTIVITY_INTERVAL_MINUTES
        || typeof allowWeb !== 'boolean' || !validDailyTokenLimit(limitTokens)) throw new Error('Invalid character activity configuration');
      const budget = { ...budgetOnDate(current.budget, now), limitTokens };
      let { status, nextRunAt } = current;
      if (current.enabled && status !== 'running') {
        if (!remainingTokens(budget)) {
          status = 'budget-exhausted';
          nextRunAt = nextLocalDay(now);
        } else if (status === 'budget-exhausted') {
          status = 'scheduled';
          nextRunAt = now + interval * MINUTE_MS;
        } else if (current.intervalMinutes !== interval) {
          nextRunAt = now + interval * MINUTE_MS;
        }
      }
      const updated = current.allowWeb && !allowWeb ? revokeClaim(document, id) : document;
      return { document: withActivity(updated, id, {
        ...current, objective: limitedText(objective, CHARACTER_ACTIVITY_MAX_OBJECTIVE_LENGTH), intervalMinutes: interval, allowWeb,
        budget, status, nextRunAt,
      }), value: undefined };
    });
  });
}

/** Called only after the role deletion is confirmed by storage. */
export function removeCharacterActivity(id: string): Promise<void> {
  return reported(async () => {
    if (!validId(id)) throw new Error('Invalid character');
    abortLocal(id, 'Character removed');
    await transact((document) => ({ document: withdrawActivity(document, id, Date.now()), value: undefined }));
  });
}

export async function readCharacterActivityMemories(id: string): Promise<readonly CharacterActivityMemory[]> {
  if (!validId(id)) return [];
  if (!useCharacterActivityStore.getState().loaded) await queue(reload);
  return useCharacterActivityStore.getState().activities[id]?.memories ?? [];
}

async function tick(current: () => boolean = () => true): Promise<void> {
  if (!featureEnabled() || !current() || ticking) return;
  ticking = true;
  try {
    const { document } = await queue(reload);
    if (!current()) return;
    if (localRun?.claim) {
      const { characterId, id } = localRun.claim;
      const latest = document.activities[characterId];
      if (document.claim?.id !== id || document.claim.revoked || !latest?.enabled || (localRun.allowWeb && !latest.allowWeb)) {
        abortLocal(characterId, 'Activity permissions changed');
      }
      return;
    }
    if (document.claim?.expiresAt && document.claim.expiresAt > Date.now()) return;
    if (document.claim || Object.values(document.activities).some((activity) =>
      activity.enabled && (activity.nextRunAt ?? Infinity) <= Date.now())) {
      void reported(() => requestRun()).catch(() => undefined);
    }
  } finally {
    ticking = false;
  }
}

export const useCharacterActivityStore = create<ActivityStore>(() => ({
  activities: {}, liveRun: null, loaded: false, error: null,
  initialize: () => reported(async () => {
    await transact(async (document) => {
      if (!Object.keys(document.activities).length) return null;
      return { document: reconcileActivityRoles(document, await loadRoles(), Date.now()), value: undefined };
    });
  }),
  configure: configureActivity,
  start: (id) => reported(async () => {
    if (!validId(id) || !featureEnabled()) throw new Error('Character activities are disabled');
    await transact(async (before) => {
      const roles = await loadRoles();
      if (!roles.has(id)) throw new Error('Character is unavailable');
      const now = Date.now();
      const document = reconcileActivityRoles(before, roles, now);
      if (document.claim?.removed && document.claim.characterId === id) throw new Error('Previous activity is still stopping');
      const current = document.activities[id] ?? newActivity(now);
      if (current.enabled) return { document, value: undefined };
      if (!document.activities[id] && configuredActivityCount(document) >= MAX_ACTIVITIES) throw new Error('Too many character activities');
      return { document: withActivity(document, id, {
        ...current, enabled: true, status: 'scheduled', nextRunAt: now + current.intervalMinutes * MINUTE_MS,
      }), value: undefined };
    });
  }),
  pause: (id) => reported(async () => {
    if (!validId(id)) throw new Error('Invalid character');
    abortLocal(id, 'Character activity paused');
    await transact((document) => {
      const activity = document.activities[id];
      if (!activity?.enabled) return null;
      return { document: withActivity(revokeClaim(document, id), id, { ...activity, enabled: false, status: 'paused', nextRunAt: null }), value: undefined };
    });
  }),
  runNow: (id) => reported(() => validId(id) ? requestRun(id) : Promise.reject(new Error('Invalid character'))),
  clearHistory: (id) => reported(async () => {
    if (!validId(id)) throw new Error('Invalid character');
    abortLocal(id, 'Character activity history cleared');
    await transact((document) => {
      const activity = document.activities[id];
      if (!activity) return null;
      return { document: withActivity(revokeClaim(document, id), id, { ...activity, summary: null, followUp: null,
        logs: activity.logs.filter((log) => document.claim?.id === log.id),
      }), value: undefined };
    });
  }),
  forgetMemory: (id, memoryId) => reported(async () => {
    if (!validId(id) || !validId(memoryId)) throw new Error('Invalid character memory');
    abortLocal(id, 'Character memory forgotten');
    await transact((document) => {
      const activity = document.activities[id];
      if (!activity?.memories?.some((memory) => memory.id === memoryId)) return null;
      return { document: withActivity(revokeClaim(document, id), id, {
        ...activity, memories: activity.memories.filter((memory) => memory.id !== memoryId),
      }), value: undefined };
    });
  }),
  tick: () => reported(() => tick()),
}));

export function startCharacterActivityScheduler(): () => void {
  let active = true;
  const runTick = () => {
    void reported(() => tick(() => active)).catch(() => undefined).then(() => { if (active) checkActivityMessages(); });
  };
  const timer = setInterval(runTick, TICK_MS);
  const unsubscribeChat = useAgentStore.subscribe((state, previous) => {
    if (state.activeSessionId !== previous.activeSessionId || state.sessionMessagesLoading !== previous.sessionMessagesLoading
      || state.loadingSessionId !== previous.loadingSessionId || state.sessions !== previous.sessions) checkActivityMessages();
  });
  const unsubscribe = useCharactersStore.subscribe((state) => {
    if (state.loaded && localRun?.characterId && !getCharacterById(localRun.characterId)) {
      abortLocal(localRun.characterId, 'Character removed');
    }
  });
  void useCharacterActivityStore.getState().initialize().catch(() => undefined).then(runTick);
  return () => {
    active = false;
    clearInterval(timer);
    unsubscribeChat();
    unsubscribe();
    localRun?.controller.abort(new DOMException('Character scheduler stopped', 'AbortError'));
  };
}

export async function flushCharacterActivity(): Promise<void> {
  shuttingDown = true;
  localRun?.controller.abort(new DOMException('CodePapr is closing', 'AbortError'));
  await localRun?.done?.catch(() => undefined);
  await stateQueue;
}
