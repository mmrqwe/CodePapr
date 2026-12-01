import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CharacterActivityResult } from '../utils/characterActivityRunner';
import {
  CHARACTER_ACTIVITY_CLAIM_MS,
  CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT,
  CHARACTER_ACTIVITY_MAX_RUN_TOKENS,
  dayOf,
  newActivity,
  readActivityDocument,
  type ActivityDocument,
} from './characterActivityState';
import { useCharacterActivityStore } from './characterActivityStore';

const fake = vi.hoisted(() => ({
  invoke: vi.fn<(method: string, args?: { activityJson: string; expectedRevision: number }) => Promise<unknown>>(),
  runner: vi.fn(),
  enabled: true,
  roles: new Set(['a', 'b']),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: fake.invoke }));
vi.mock('../utils/characterActivityRunner', () => ({ runCharacterActivity: fake.runner }));
vi.mock('../utils/characterStorage', () => ({
  loadCharactersState: async () => ({ characters: [...fake.roles].map((id) => ({ id })) }),
}));
vi.mock('./agentStore', () => ({ useAgentStore: { getState: () => ({ settings: { experimentalCharacters: fake.enabled } }) } }));
vi.mock('./charactersStore', () => ({
  getCharacterById: (id: string) => fake.roles.has(id) ? { id } : null,
  useCharactersStore: { getState: () => ({ loaded: true, loadCharacters: async () => undefined }) },
}));

const NOW = Date.parse('2026-12-01T12:00:00Z');
const store = useCharacterActivityStore.getState;
let document: ActivityDocument;
let revision: number;
let beforeSave: ((next: ActivityDocument) => Promise<void>) | undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  fake.enabled = true;
  fake.roles = new Set(['a', 'b']);
  document = readActivityDocument(null);
  revision = 0;
  beforeSave = undefined;
  fake.invoke.mockReset();
  fake.runner.mockReset().mockResolvedValue({
    status: 'completed', summary: 'Private activity note', followUp: 'Revisit the idea',
    sources: [], usage: { calls: 1, inputTokens: 40, outputTokens: 20, totalTokens: 60,
      cachedInputTokens: 0, cacheWriteTokens: 0 }, costUsd: null,
  } satisfies CharacterActivityResult);
  fake.invoke.mockImplementation(async (method, args) => {
    if (method === 'load_character_activity') return { activityJson: revision === 0 ? null : JSON.stringify(document), revision };
    if (method !== 'save_character_activity' || !args) throw new Error(`Unexpected command ${method}`);
    const next = readActivityDocument(args.activityJson);
    await beforeSave?.(next);
    if (args.expectedRevision !== revision) throw 'character-activity-conflict';
    document = next;
    revision += 7;
    return { revision };
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('character activity scheduling', () => {
  it('does not dispatch a model when off or before the first automatic deadline', async () => {
    await store().tick();
    await expect(store().runNow('a')).rejects.toThrow();
    await store().start('a');
    expect(store().activities.a).toMatchObject({ enabled: true, objective: '', nextRunAt: NOW + 3_600_000 });
    expect(store().activities.a.budget.limitTokens).toBe(10_000_000);
    await store().tick();
    fake.enabled = false;
    await expect(store().runNow('a')).rejects.toThrow();
    vi.setSystemTime(NOW + 3_600_001);
    await store().tick();
    expect(fake.runner).not.toHaveBeenCalled();
  });

  it('reserves tokens and claims before dispatch, then keeps follow-up history scoped to its role', async () => {
    await store().start('a');
    await store().start('b');
    fake.runner.mockImplementationOnce(async (input) => {
      expect(document.claim?.characterId).toBe('a');
      expect(document.activities.a.budget.usedTokens).toBe(CHARACTER_ACTIVITY_MAX_RUN_TOKENS);
      expect(input).toMatchObject({ maxInputTokens: 2048, maxOutputTokens: 512, maxTotalTokens: 2560, allowWeb: false });
      return { status: 'resting', summary: 'Only A remembers this', followUp: 'Check later', sources: [],
        usage: { calls: 1, inputTokens: 40, outputTokens: 20, totalTokens: 60 }, costUsd: null };
    });
    await store().runNow('a');
    expect(document.activities.a).toMatchObject({ status: 'resting', followUp: 'Check later', budget: { usedTokens: 60 } });
    await store().runNow('a');
    expect(fake.runner.mock.calls[1][0].history).toEqual([{ summary: 'Only A remembers this', completedAt: NOW, followUp: 'Check later' }]);
    await store().runNow('b');
    expect(fake.runner.mock.calls[2][0].history).toEqual([]);
  });

  it('retains the full reservation when actual usage is unknown and stops at the daily budget', async () => {
    await store().configure('a', { dailyTokenLimit: 10_240 });
    await store().start('a');
    fake.runner.mockResolvedValue({ status: 'completed', summary: 'Activity note', sources: [], usage: null, costUsd: null });
    for (let i = 0; i < 4; i += 1) await store().runNow('a');
    await expect(store().runNow('a')).rejects.toThrow(/daily budget/);
    expect(fake.runner).toHaveBeenCalledTimes(4);
    expect(document.activities.a).toMatchObject({ status: 'budget-exhausted', budget: { usedTokens: 10240 } });
  });

  it('raises an exhausted limit, persists a custom 60M cap, and preserves usage when lowered', async () => {
    await store().configure('a', { dailyTokenLimit: CHARACTER_ACTIVITY_MAX_RUN_TOKENS });
    await store().start('a');
    fake.runner.mockResolvedValue({ status: 'completed', summary: 'Activity note', sources: [], usage: null, costUsd: null });
    await store().runNow('a');
    expect(document.activities.a.status).toBe('budget-exhausted');

    await store().configure('a', { dailyTokenLimit: 60_000_000 });
    expect(document.activities.a).toMatchObject({
      status: 'scheduled', nextRunAt: NOW + 3_600_000,
      budget: { usedTokens: CHARACTER_ACTIVITY_MAX_RUN_TOKENS, limitTokens: 60_000_000 },
    });
    useCharacterActivityStore.setState({ loaded: false, activities: {} });
    await store().initialize();
    expect(store().activities.a.budget.limitTokens).toBe(60_000_000);
    await store().configure('a', { dailyTokenLimit: 1 });
    expect(document.activities.a).toMatchObject({
      status: 'budget-exhausted', budget: { usedTokens: CHARACTER_ACTIVITY_MAX_RUN_TOKENS, limitTokens: 1 },
    });
    await expect(store().runNow('a')).rejects.toThrow(/daily budget/);
    expect(fake.runner).toHaveBeenCalledOnce();
  });

  it('migrates old default budgets with their same-day charges and history', async () => {
    const legacy = {
      version: 1, claim: null, activities: { a: {
        ...newActivity(NOW), enabled: true, status: 'budget-exhausted', lastRunAt: NOW,
        nextRunAt: new Date(NOW).setHours(24, 0, 0, 0), summary: 'Old note',
        budget: { day: dayOf(NOW), usedTokens: 10_240, limitTokens: 10_240 },
        logs: [{ id: 'old-run', status: 'succeeded', trigger: 'manual', startedAt: NOW, finishedAt: NOW, summary: 'Old note' }],
      } },
    };
    document = legacy as unknown as ActivityDocument;
    revision = 1;
    await store().initialize();
    expect(store().activities.a).toMatchObject({
      status: 'scheduled', summary: 'Old note', budget: { usedTokens: 10_240, limitTokens: CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT },
      logs: [{ id: 'old-run', summary: 'Old note' }],
    });
    await store().configure('a', { dailyTokenLimit: 70_000_000 });
    expect(document.version).toBe(2);
    expect(document.activities.a.budget).toEqual({ day: dayOf(NOW), usedTokens: 10_240, limitTokens: 70_000_000 });
    expect(document.activities.a.logs).toHaveLength(1);
  });

  it('rolls over usage at local midnight while retaining the chosen limit', async () => {
    await store().configure('a', { dailyTokenLimit: CHARACTER_ACTIVITY_MAX_RUN_TOKENS });
    await store().start('a');
    fake.runner.mockResolvedValue({ status: 'completed', summary: 'Activity note', sources: [], usage: null, costUsd: null });
    await store().runNow('a');
    const midnight = new Date(NOW).setHours(24, 0, 0, 0);
    expect(document.activities.a.nextRunAt).toBe(midnight);
    vi.setSystemTime(midnight);
    await store().initialize();
    expect(store().activities.a.budget).toEqual({ day: dayOf(midnight), usedTokens: 0, limitTokens: CHARACTER_ACTIVITY_MAX_RUN_TOKENS });
    await store().runNow('a');
    expect(document.activities.a.budget).toEqual({ day: dayOf(midnight), usedTokens: CHARACTER_ACTIVITY_MAX_RUN_TOKENS, limitTokens: CHARACTER_ACTIVITY_MAX_RUN_TOKENS });
    expect(fake.runner).toHaveBeenCalledTimes(2);
  });

  it('rejects invalid limits and avoids overflow when admitting a run', async () => {
    await expect(store().configure('a', { dailyTokenLimit: 0 })).rejects.toThrow('Invalid');
    await expect(store().configure('a', { dailyTokenLimit: 1.5 })).rejects.toThrow('Invalid');
    await expect(store().configure('a', { dailyTokenLimit: Number.MAX_SAFE_INTEGER + 1 })).rejects.toThrow('Invalid');
    await store().configure('a', { dailyTokenLimit: Number.MAX_SAFE_INTEGER });
    await store().start('a');
    document.activities.a.budget.usedTokens = Number.MAX_SAFE_INTEGER - CHARACTER_ACTIVITY_MAX_RUN_TOKENS + 1;
    await expect(store().runNow('a')).rejects.toThrow(/daily budget/);
    expect(fake.runner).not.toHaveBeenCalled();
  });

  it('claims a run without crypto.randomUUID on a desktop custom scheme', async () => {
    const getRandomValues = vi.fn((bytes: Uint8Array) => bytes.fill(42));
    vi.stubGlobal('crypto', { getRandomValues });
    await store().start('a');
    await store().runNow('a');
    expect(getRandomValues).toHaveBeenCalledOnce();
    expect(document.activities.a.logs[0].id).toBe('2a2a2a2a-2a2a-4a2a-aa2a-2a2a2a2a2a2a');
  });

  it('never calls the model when persistence fails or a pause arrives during durable claim creation', async () => {
    await store().start('a');
    beforeSave = async () => { throw new Error('Storage unavailable'); };
    await expect(store().runNow('a')).rejects.toThrow('Storage unavailable');
    expect(fake.runner).not.toHaveBeenCalled();

    let resume!: () => void;
    let markSaved!: () => void;
    const saveStarted = new Promise<void>((resolve) => { markSaved = resolve; });
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    beforeSave = async (next) => {
      if (next.claim && !document.claim) { markSaved(); await gate; }
    };
    const running = store().runNow('a');
    await saveStarted;
    const pausing = store().pause('a');
    resume();
    await Promise.all([running, pausing]);
    expect(fake.runner).not.toHaveBeenCalled();
    expect(document.claim).toBeNull();
    expect(document.activities.a).toMatchObject({ enabled: false, status: 'paused' });
  });

  it('preserves another process’s live claim and recovers an expired one without repeating it', async () => {
    await store().start('a');
    beforeSave = async (next) => {
      if (!next.claim) return;
      beforeSave = undefined;
      const id = 'foreign-claim';
      const activity = next.activities.a;
      document = { ...next, claim: { ...next.claim, id }, activities: {
        ...next.activities, a: { ...activity, logs: [{ ...activity.logs[0], id }, ...activity.logs.slice(1)] },
      } };
      revision += 1;
    };
    await expect(store().runNow('a')).rejects.toThrow();
    await store().tick();
    expect(document.claim?.id).toBe('foreign-claim');
    vi.setSystemTime(NOW + CHARACTER_ACTIVITY_CLAIM_MS + 1);
    await store().tick();
    await vi.waitFor(() => expect(document.claim).toBeNull());
    expect(document.activities.a.logs[0]).toMatchObject({ id: 'foreign-claim', status: 'interrupted' });
    expect(document.activities.a.nextRunAt).toBeGreaterThan(Date.now());
    expect(fake.runner).not.toHaveBeenCalled();
  });

  it('skips a missing persisted role even with an enabled schedule', async () => {
    await store().start('a');
    fake.roles.delete('a');
    vi.setSystemTime(NOW + 3_600_001);
    await store().tick();
    await vi.waitFor(() => expect(fake.invoke.mock.calls.filter(([method]) => method === 'load_character_activity').length).toBeGreaterThan(2));
    expect(document.activities.a.enabled).toBe(true);
    expect(fake.runner).not.toHaveBeenCalled();
  });

  it('coalesces overdue ticks and waits for the next interval after a model failure', async () => {
    await store().start('a');
    vi.setSystemTime(NOW + 4 * 3_600_000);
    fake.runner.mockRejectedValueOnce(new Error('Temporary provider failure'));
    await Promise.all([store().tick(), store().tick()]);
    await vi.waitFor(() => expect(document.activities.a.status).toBe('failed'));
    expect(document.activities.a.logs[0]).toMatchObject({ trigger: 'scheduled', status: 'failed' });
    expect(document.activities.a.nextRunAt).toBe(document.activities.a.lastRunAt! + 3_600_000);
    await store().tick();
    expect(fake.runner).toHaveBeenCalledTimes(1);
  });
});
