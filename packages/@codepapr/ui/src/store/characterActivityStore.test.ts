import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CharacterActivityRunInput, CharacterActivityResult } from '../utils/characterActivityRunner';
import { activityMemoryForChat } from '../utils/characterActivityMemory';
import {
  CHARACTER_ACTIVITY_CLAIM_MS,
  CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT,
  MAX_ACTIVITIES,
  dayOf,
  newActivity,
  readActivityDocument,
  type ActivityDocument,
} from './characterActivityState';
import { readCharacterActivityMemories, removeCharacterActivity, useCharacterActivityStore } from './characterActivityStore';

const fake = vi.hoisted(() => ({
  invoke: vi.fn<(method: string, args?: { activityJson: string; expectedRevision: number }) => Promise<unknown>>(),
  runner: vi.fn(),
  listCharacters: vi.fn(),
  enabled: true,
  roles: new Set(['a', 'b']),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: fake.invoke }));
vi.mock('../utils/characterActivityRunner', () => ({ runCharacterActivity: fake.runner }));
vi.mock('../utils/characterStorage', () => ({
  loadCharactersState: fake.listCharacters,
}));
vi.mock('./agentStore', () => ({ useAgentStore: { getState: () => ({ settings: { experimentalCharacters: fake.enabled } }) } }));
vi.mock('./charactersStore', () => ({
  getCharacterById: (id: string) => fake.roles.has(id) ? { id } : null,
  useCharactersStore: { getState: () => ({ loaded: true, loadCharacters: async () => undefined }) },
}));

const NOW = Date.parse('2026-12-01T12:00:00Z');
const DAILY_TEST_LIMIT = 2_560;
const store = useCharacterActivityStore.getState;
let document: ActivityDocument;
let revision: number;
let beforeSave: ((next: ActivityDocument) => Promise<void>) | undefined;
let afterSave: ((next: ActivityDocument) => void) | undefined;

async function chargeCall(input: CharacterActivityRunInput, total: number | null, reservation = 2_560) {
  const authorization = await input.accounting!.reserve(100, reservation - 100, 0);
  if (authorization.outputTokens) await input.accounting!.settle(total);
}

const resultWithoutUsage = {
  status: 'completed', summary: 'Activity note', sources: [], usage: null, costUsd: null,
} satisfies CharacterActivityResult;

async function completeWithoutUsage(input: CharacterActivityRunInput) {
  await chargeCall(input, null);
  return resultWithoutUsage;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  fake.enabled = true;
  fake.roles = new Set(['a', 'b']);
  document = readActivityDocument(null);
  revision = 0;
  beforeSave = undefined;
  afterSave = undefined;
  fake.invoke.mockReset();
  fake.listCharacters.mockReset().mockImplementation(async () => ({ characters: [...fake.roles].map((id) => ({ id })) }));
  fake.runner.mockReset().mockImplementation(async (input: CharacterActivityRunInput) => {
    await chargeCall(input, 60);
    return { status: 'completed', summary: 'Private activity note', followUp: 'Revisit the idea',
      sources: [], usage: { calls: 1, inputTokens: 40, outputTokens: 20, totalTokens: 60,
        cachedInputTokens: 0, cacheWriteTokens: 0 }, costUsd: null } satisfies CharacterActivityResult;
  });
  fake.invoke.mockImplementation(async (method, args) => {
    if (method === 'load_character_activity') return { activityJson: revision === 0 ? null : JSON.stringify(document), revision };
    if (method !== 'save_character_activity' || !args) throw new Error(`Unexpected command ${method}`);
    const next = readActivityDocument(args.activityJson);
    await beforeSave?.(next);
    if (args.expectedRevision !== revision) throw 'RPC error [-32603]: character-activity-conflict';
    document = next;
    revision += 7;
    const savedRevision = revision;
    afterSave?.(next);
    return { revision: savedRevision };
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('character activity scheduling', () => {
  it('preserves observed actions and the original objective when a run fails before a summary', async () => {
    await store().configure('a', { objective: 'Track release notes', allowWeb: true });
    await store().start('a');
    fake.runner.mockImplementationOnce(async ({ onProgress, accounting }: CharacterActivityRunInput) => {
      await accounting!.reserve(100, 500, 0);
      await accounting!.settle(431);
      onProgress?.({ kind: 'model', model: 'release-model' });
      onProgress?.({ kind: 'web', step: { kind: 'search', target: 'release notes', status: 'succeeded', resultCount: 1 },
        sources: [{ url: 'https://example.com/releases', title: 'Release notes' }] });
      await accounting!.reserve(200, 800, 0);
      throw new Error('Temporary provider failure');
    });
    await expect(store().runNow('a')).rejects.toThrow('Temporary provider failure');
    expect(document.activities.a.logs[0]).toMatchObject({
      status: 'failed', objective: 'Track release notes', model: 'release-model', modelCalls: 1,
      steps: [{ kind: 'search', target: 'release notes', status: 'succeeded', resultCount: 1 }],
      sources: [{ url: 'https://example.com/releases', title: 'Release notes' }],
    });
    expect(document.activities.a.budget.usedTokens).toBe(1_431);
  });

  it('charges a long web run against the daily allowance and renews the claim between calls', async () => {
    await store().configure('a', { allowWeb: true, dailyTokenLimit: 50_000 });
    await store().start('a');
    fake.runner.mockImplementationOnce(async ({ remainingDailyTokens, accounting }: CharacterActivityRunInput) => {
      expect(remainingDailyTokens).toBe(50_000);
      expect(document.activities.a.budget.usedTokens).toBe(0);
      expect(await accounting!.reserve(4_000, 20_000, 0)).toEqual({ outputTokens: 20_000, remaining: 50_000 });
      expect(document.activities.a.budget.usedTokens).toBe(24_000);
      expect(store().activities.a.budget.usedTokens).toBe(0);
      expect(await accounting!.settle(16_000)).toBe(34_000);
      vi.setSystemTime(NOW + 120_001);
      await accounting!.renew();
      vi.setSystemTime(NOW + CHARACTER_ACTIVITY_CLAIM_MS + 1);
      expect(await accounting!.reserve(5_000, 36_000, 3_000)).toEqual({ outputTokens: 26_000, remaining: 34_000 });
      expect(document.activities.a.budget.usedTokens).toBe(47_000);
      await accounting!.settle(15_000);
      return { ...resultWithoutUsage, task: 'Check public releases' };
    });
    await store().runNow('a');
    expect(document.activities.a.budget.usedTokens).toBe(31_000);
    expect(document.activities.a.logs[0]?.task).toBe('Check public releases');
  });

  it('honors a lowered daily limit before the next call and does not charge an unsent request', async () => {
    await store().configure('a', { dailyTokenLimit: 50_000 });
    await store().start('a');
    fake.runner.mockImplementationOnce(async ({ accounting }: CharacterActivityRunInput) => {
      expect(await accounting!.reserve(1_000, 20_000, 0)).toMatchObject({ outputTokens: 20_000 });
      await accounting!.settle(9_000);
      await store().configure('a', { dailyTokenLimit: 10_000 });
      expect(await accounting!.reserve(980, 4_000, 0)).toEqual({ outputTokens: 0, remaining: 1_000 });
      return resultWithoutUsage;
    });
    await store().runNow('a');
    expect(document.activities.a.budget).toMatchObject({ usedTokens: 9_000, limitTokens: 10_000 });
  });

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

  it('starts and reschedules an automatic activity at the persisted one-minute interval', async () => {
    await expect(store().configure('a', { intervalMinutes: 0 })).rejects.toThrow('Invalid');
    await store().configure('a', { intervalMinutes: 1 });
    await store().start('a');
    await store().initialize();
    expect(store().activities.a).toMatchObject({ intervalMinutes: 1, nextRunAt: NOW + 60_000 });
    vi.setSystemTime(NOW + 59_999);
    await store().tick();
    expect(fake.runner).not.toHaveBeenCalled();
    vi.setSystemTime(NOW + 60_000);
    await store().tick();
    await vi.waitFor(() => expect(document.activities.a.logs[0]?.status).toBe('succeeded'));
    expect(document.activities.a.nextRunAt).toBe(document.activities.a.lastRunAt! + 60_000);
  });

  it('retains a role’s findings and interests across runs, reload and journal deletion', async () => {
    await store().start('a');
    await store().start('b');
    const first = { topic: '游戏配乐', finding: '原声版本里有一段弦乐独奏。', interest: '对同一主题的编曲变化感兴趣。' };
    fake.runner.mockResolvedValueOnce({ ...resultWithoutUsage, memoryUpdate: first,
      sources: [{ url: 'https://example.com/score' }] } satisfies CharacterActivityResult);
    await store().runNow('a');
    const [memory] = await readCharacterActivityMemories('a');
    expect(memory).toMatchObject({ topic: '游戏配乐', findings: [{ text: first.finding, sources: [{ url: 'https://example.com/score' }] }] });
    expect(memory?.interest).toBeUndefined();

    fake.runner.mockImplementationOnce(async ({ memories }: CharacterActivityRunInput) => {
      expect(memories?.[0]?.id).toBe(memory?.id);
      return { ...resultWithoutUsage, memoryUpdate: { ...first, topicId: memory?.id, topic: '配乐版本',
        finding: '另一个版本改用打击乐。', nextStep: '对照两个版本。' } } satisfies CharacterActivityResult;
    });
    await store().runNow('a');
    fake.runner.mockResolvedValueOnce({ ...resultWithoutUsage, chatMessage: '我刚发现另一个版本用了打击乐。',
      memoryUpdate: { ...first, topicId: memory?.id, finding: '另一个版本改用打击乐！' } } satisfies CharacterActivityResult);
    await store().runNow('a');
    expect(document.activities.a.logs[0]?.chat).toBeUndefined();
    expect(await readCharacterActivityMemories('b')).toEqual([]);
    await store().clearHistory('a');
    useCharacterActivityStore.setState({ loaded: false, activities: {} });
    const stored = await readCharacterActivityMemories('a');
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ topic: '游戏配乐', interest: first.interest, nextStep: '对照两个版本。',
      findings: [{ text: '另一个版本改用打击乐。' }, { text: first.finding }] });
    expect(activityMemoryForChat(stored, '游戏配乐查得怎么样？')).toContain(first.finding);
    expect(activityMemoryForChat(stored, '你最近的兴趣是什么？')).toContain(first.interest);
    expect(activityMemoryForChat(stored, '怎样煮面条？')).toBe('');

    await store().forgetMemory('a', stored[0]!.id);
    expect(await readCharacterActivityMemories('a')).toEqual([]);
    expect(document.activities.a.logs).toEqual([]);
    expect(document.activities.a.enabled).toBe(true);
  });

  it('reserves tokens and claims before dispatch, then keeps follow-up history scoped to its role', async () => {
    await store().start('a');
    await store().start('b');
    fake.runner.mockImplementationOnce(async (input: CharacterActivityRunInput) => {
      expect(document.claim?.characterId).toBe('a');
      expect(document.activities.a.budget.usedTokens).toBe(0);
      expect(input).toMatchObject({ remainingDailyTokens: CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT, allowWeb: false });
      await chargeCall(input, 60);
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
    fake.runner.mockImplementation(completeWithoutUsage);
    for (let i = 0; i < 4; i += 1) await store().runNow('a');
    await expect(store().runNow('a')).rejects.toThrow(/daily budget/);
    expect(fake.runner).toHaveBeenCalledTimes(4);
    expect(document.activities.a).toMatchObject({ status: 'budget-exhausted', budget: { usedTokens: 10240 } });
  });

  it('raises an exhausted limit, persists a custom 60M cap, and preserves usage when lowered', async () => {
    await store().configure('a', { dailyTokenLimit: DAILY_TEST_LIMIT });
    await store().start('a');
    fake.runner.mockImplementation(completeWithoutUsage);
    await store().runNow('a');
    expect(document.activities.a.status).toBe('budget-exhausted');

    await store().configure('a', { dailyTokenLimit: 60_000_000 });
    expect(document.activities.a).toMatchObject({
      status: 'scheduled', nextRunAt: NOW + 3_600_000,
      budget: { usedTokens: DAILY_TEST_LIMIT, limitTokens: 60_000_000 },
    });
    useCharacterActivityStore.setState({ loaded: false, activities: {} });
    await store().initialize();
    expect(store().activities.a.budget.limitTokens).toBe(60_000_000);
    await store().configure('a', { dailyTokenLimit: 1 });
    expect(document.activities.a).toMatchObject({
      status: 'budget-exhausted', budget: { usedTokens: DAILY_TEST_LIMIT, limitTokens: 1 },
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
    await store().configure('a', { dailyTokenLimit: DAILY_TEST_LIMIT });
    await store().start('a');
    fake.runner.mockImplementation(completeWithoutUsage);
    await store().runNow('a');
    const midnight = new Date(NOW).setHours(24, 0, 0, 0);
    expect(document.activities.a.nextRunAt).toBe(midnight);
    vi.setSystemTime(midnight);
    await store().initialize();
    expect(store().activities.a.budget).toEqual({ day: dayOf(midnight), usedTokens: 0, limitTokens: DAILY_TEST_LIMIT });
    await store().runNow('a');
    expect(document.activities.a.budget).toEqual({ day: dayOf(midnight), usedTokens: DAILY_TEST_LIMIT, limitTokens: DAILY_TEST_LIMIT });
    expect(fake.runner).toHaveBeenCalledTimes(2);
  });

  it('rejects invalid limits and avoids overflow when admitting a run', async () => {
    await expect(store().configure('a', { dailyTokenLimit: 0 })).rejects.toThrow('Invalid');
    await expect(store().configure('a', { dailyTokenLimit: 1.5 })).rejects.toThrow('Invalid');
    await expect(store().configure('a', { dailyTokenLimit: Number.MAX_SAFE_INTEGER + 1 })).rejects.toThrow('Invalid');
    await store().configure('a', { dailyTokenLimit: Number.MAX_SAFE_INTEGER });
    await store().start('a');
    document.activities.a.budget.usedTokens = Number.MAX_SAFE_INTEGER;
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

  it('does not dispatch after another window pauses a committed claim before its receipt arrives', async () => {
    await store().start('a');
    afterSave = (next) => {
      if (!next.claim) return;
      afterSave = undefined;
      document = {
        ...next, claim: { ...next.claim, revoked: true },
        activities: { ...next.activities, a: { ...next.activities.a, enabled: false, status: 'paused', nextRunAt: null } },
      };
      revision += 1;
    };

    await store().runNow('a');

    expect(fake.runner).not.toHaveBeenCalled();
    expect(document.claim).toBeNull();
    expect(document.activities.a).toMatchObject({ enabled: false, status: 'paused', budget: { usedTokens: 0 } });
    expect(document.activities.a.logs[0]).toMatchObject({ status: 'interrupted' });
  });

  it('does not dispatch a committed claim for a role deleted before its receipt arrives', async () => {
    await store().start('a');
    afterSave = (next) => {
      if (!next.claim) return;
      afterSave = undefined;
      fake.roles.delete('a');
    };

    await store().runNow('a');

    expect(fake.runner).not.toHaveBeenCalled();
    expect(document.claim).toBeNull();
    await store().initialize();
    expect(document.activities.a).toBeUndefined();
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

  it('retries a desktop host conflict without overwriting another role’s change', async () => {
    await store().start('a');
    beforeSave = async () => {
      beforeSave = undefined;
      document = { ...document, activities: {
        ...document.activities, b: { ...newActivity(NOW), objective: 'From another window' },
      } };
      revision += 1;
    };

    await store().configure('a', { objective: 'From this window' });

    expect(document.activities.a.objective).toBe('From this window');
    expect(document.activities.b.objective).toBe('From another window');
  });

  it('removes an enabled schedule for a confirmed missing role without a model call', async () => {
    await store().start('a');
    fake.roles.delete('a');
    vi.setSystemTime(NOW + 3_600_001);
    await store().tick();
    await vi.waitFor(() => expect(document.activities.a).toBeUndefined());
    expect(document.claim).toBeNull();
    expect(fake.runner).not.toHaveBeenCalled();
  });

  it('recovers slots from previously deleted roles and retains other settings across reload', async () => {
    document.activities = Object.fromEntries(Array.from({ length: MAX_ACTIVITIES - 1 }, (_, index) => [
      `deleted-${index}`, newActivity(NOW),
    ]));
    document.activities.b = { ...newActivity(NOW), summary: 'B journal' };
    revision = 7;

    await store().configure('a', { objective: 'A new activity' });
    await store().start('a');
    useCharacterActivityStore.setState({ loaded: false, activities: {} });
    await store().initialize();

    expect(Object.keys(document.activities).sort()).toEqual(['a', 'b']);
    expect(store().activities.a).toMatchObject({ enabled: true, objective: 'A new activity' });
    expect(store().activities.b.summary).toBe('B journal');
    expect(fake.listCharacters).toHaveBeenCalledWith({ requireComplete: true });
  });

  it('leaves records unchanged when the role inventory cannot be verified', async () => {
    await store().start('a');
    const before = document;
    fake.invoke.mockClear();
    fake.listCharacters.mockRejectedValueOnce(new Error('Incomplete role inventory'));

    await expect(store().initialize()).rejects.toThrow('Incomplete role inventory');

    expect(document).toBe(before);
    expect(fake.invoke).toHaveBeenCalledExactlyOnceWith('load_character_activity', undefined);
    expect(fake.runner).not.toHaveBeenCalled();
  });

  it('releases a removed role’s slot while retaining a foreign execution claim until expiry', async () => {
    const deleted = 'deleted-active';
    for (let index = 0; index < MAX_ACTIVITIES - 1; index += 1) {
      const id = `role-${index}`;
      fake.roles.add(id);
      document.activities[id] = newActivity(NOW);
    }
    document.claim = { id: 'foreign-claim', characterId: deleted, day: dayOf(NOW), expiresAt: NOW + CHARACTER_ACTIVITY_CLAIM_MS };
    document.activities[deleted] = { ...newActivity(NOW), enabled: true, status: 'running', nextRunAt: NOW + 3_600_000,
      summary: 'Old private journal', logs: [
        { id: 'foreign-claim', startedAt: NOW, finishedAt: null, status: 'running', trigger: 'scheduled' },
        { id: 'previous', startedAt: NOW - 1000, finishedAt: NOW - 900, status: 'succeeded', trigger: 'scheduled', summary: 'Old private journal' },
      ],
    };
    revision = 7;

    await removeCharacterActivity(deleted);
    expect(document.claim).toMatchObject({ id: 'foreign-claim', removed: true, revoked: true });
    expect(document.activities[deleted]).toMatchObject({ enabled: false, summary: null, logs: [{ id: 'foreign-claim' }] });
    expect(document.activities[deleted].logs).toHaveLength(1);
    await store().start('a');
    expect(Object.keys(document.activities)).toHaveLength(MAX_ACTIVITIES + 1);
    await expect(store().runNow('a')).rejects.toThrow(/another character activity is running/i);

    vi.setSystemTime(NOW + CHARACTER_ACTIVITY_CLAIM_MS + 1);
    await store().initialize();
    expect(document.claim).toBeNull();
    expect(document.activities[deleted]).toBeUndefined();
    expect(document.activities.a.enabled).toBe(true);
    expect(Object.keys(document.activities)).toHaveLength(MAX_ACTIVITIES);
    expect(fake.runner).not.toHaveBeenCalled();
  });

  it('does not recreate a removed role’s journal when its local model returns late', async () => {
    await store().start('a');
    let resolve!: (result: CharacterActivityResult) => void;
    fake.runner.mockImplementationOnce(() => new Promise<CharacterActivityResult>((done) => { resolve = done; }));
    const running = store().runNow('a');
    await vi.waitFor(() => expect(fake.runner).toHaveBeenCalledOnce());
    fake.roles.delete('a');

    await removeCharacterActivity('a');
    await running;
    resolve({ status: 'completed', summary: 'Late private note', sources: [], usage: null, costUsd: null });
    await store().initialize();

    expect(document.claim).toBeNull();
    expect(document.activities.a).toBeUndefined();
    expect(store().activities.a).toBeUndefined();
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
