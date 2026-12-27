import type { IMessage } from '@codepapr/types';
import { expect, it, vi } from 'vitest';
import {
  buildSessionBootstrapMessage, coreMessagesToContextMessages, createContextCompactionHandler,
} from '../../agent/compactionHandler';
import { buildEffectiveContextMessages, legacyContextMessages, measureWireTokens } from '../../utils/contextCompaction';
import { computeSurfaceNodes, projectSessionMessages } from '../../utils/contextSurface';
import { useAgentStore } from '../agentStore';
import { createCompactionScope } from './compactionScope';
import { maybeGenerateContextCheckpoint } from './contextCheckpoint';
import * as memoryPipeline from './memoryTurnPipeline';
import { createMidLoopCommit } from './midLoopCompaction';
import { normalizeSettings } from './settingsNormalizer';
import type { StoreGet, StoreSet, UIMessage } from './types';

const user = { role: 'user', id: 'goal', content: 'Document integer arithmetic', timestamp: 1 } as const;

function readSteps(start: number): IMessage[] {
  return Array.from({ length: 10 }, (_, offset): IMessage[] => {
    const id = String(start + offset);
    const content = 'step ' + id + ' ' + 'x'.repeat(1600);
    return [
      { role: 'assistant', id: 'worker-' + id, content: 'checking ' + id, timestamp: 2 * Number(id),
        toolCalls: [{ id, name: 'read', arguments: { path: id + '.md' } }] },
      { role: 'tool', id: 'tool-' + id, content, timestamp: 2 * Number(id) + 1,
        toolResult: { toolCallId: id, success: true, result: content } },
    ];
  }).flat();
}

function fixture() {
  const settings = normalizeSettings({
    model: 'mock', lang: 'en', maxContextTokens: 6000, compactionModel: 'fast', fastModelEnabled: false,
  });
  const state: ReturnType<StoreGet> = {
    ...useAgentStore.getInitialState(), messages: [user], activeSessionId: 's', sessionMessages: { s: [user] },
  };
  const get = () => state;
  const set: StoreSet = patch => Object.assign(state, typeof patch === 'function' ? patch(state) : patch);
  const replace = (messages: UIMessage[]) => set({ messages, sessionMessages: { s: messages } });
  return { settings, state, get, set, replace };
}

it('commits repeated folds in one live turn to the desktop archive and resumes the exact tool tail', async () => {
  const { settings, state, get, set, replace } = fixture();
  const reject = vi.fn(async () => false);
  let generation = 0;
  const commit = createMidLoopCommit({
    get, set, workspace: '', sessionId: 's', settings, ownsTurn: () => true, roleplay: true,
    scope: createCompactionScope(set, get, () => () => {}),
    writer: {
      reject,
      async commit({ checkpointMessageId }) {
        generation++;
        replace(state.messages.map(row => row.id === checkpointMessageId
          ? { ...row, contextCheckpoint: { ...row.contextCheckpoint!, generation } } : row));
        return true;
      },
    },
  });
  const { handler } = createContextCompactionHandler(settings, 'openai', 's', undefined, undefined, commit);
  let log: IMessage[] = [buildSessionBootstrapMessage('test'), user];
  for (const start of [1, 11, 21]) {
    const steps = readSteps(start);
    const rows = coreMessagesToContextMessages(steps).map(row => ({ ...row, id: row.id.replace('worker-', 'ui-') }));
    replace([...state.messages, ...rows]);
    const result = await handler([...log, ...steps], 'token-limit', {
      signal: new AbortController().signal, userMessageId: user.id,
    });
    expect(reject).not.toHaveBeenCalled();
    expect(result).not.toBeNull();
    log = result!.messages;
    expect(log[1].content.split(user.content)).toHaveLength(2);
    expect(log[1].content).not.toContain('Q: …');
    const active = projectSessionMessages(state.messages, computeSurfaceNodes(state.messages))!;
    expect(legacyContextMessages(state.messages).map(row => row.id)).toEqual(active.map(row => row.id));
    const modelHistory = buildEffectiveContextMessages(active);
    expect(modelHistory.map(m => m.content)).toEqual(log.slice(1).map(m => m.content));
    expect(modelHistory.filter(m => m.toolResult).map(m => m.toolResult!.toolCallId))
      .toEqual([start + 7, start + 8, start + 9].map(String));
  }
  expect(generation).toBe(3);
  const last = legacyContextMessages(state.messages)[0].contextCheckpoint!;
  expect(last).toMatchObject({
    sourceStartMessageId: 'ui-18', sourceEndMessageId: 'ui-27', retainedTailStartMessageId: 'ui-28',
  });
  expect(state.messages.filter(m => m.toolInvocations)).toHaveLength(30);
});

it.each(['cancel', 'edit'])('does not commit a stale repeat fold after a late %s', async mode => {
  const { settings, state, get, set, replace } = fixture();
  const controller = new AbortController();
  const turn = { signal: controller.signal, userMessageId: user.id };
  const initial = [buildSessionBootstrapMessage('guide'), user, ...readSteps(1)];
  const first = await createContextCompactionHandler(settings, 'openai', 's').handler(initial, 'token-limit', turn);
  const log = [...first!.messages, ...readSteps(11)];
  const rows = coreMessagesToContextMessages(log.slice(1));
  replace(rows);
  const writer = { commit: vi.fn(async () => true), reject: vi.fn(async () => false) };
  const curate = vi.spyOn(memoryPipeline, 'runPreCompactCurator').mockImplementationOnce(async () => {
    if (mode === 'cancel') controller.abort();
    else replace([{ ...user, content: 'new goal' }]);
  });
  try {
    const commit = createMidLoopCommit({
      get, set, workspace: '', sessionId: 's', settings, roleplay: false,
      ownsTurn: () => !controller.signal.aborted, scope: createCompactionScope(set, get, () => () => {}), writer,
    });
    const config = createContextCompactionHandler(settings, 'openai', 's', undefined, undefined, commit);
    expect(await config.handler(log, 'token-limit', turn)).toBeNull();
    expect(curate).toHaveBeenCalledOnce();
    expect(writer.commit).not.toHaveBeenCalled();
    expect(writer.reject).not.toHaveBeenCalled();
    expect(state.messages).toEqual(mode === 'cancel' ? rows : [{ ...user, content: 'new goal' }]);
  } finally {
    curate.mockRestore();
  }
});

it('respects the actual wire budget on manual folds, reloads and a newly edited question', async () => {
  const settings = { ...normalizeSettings({ lang: 'en', fastModelEnabled: false, compactionModel: 'fast' }),
    maxContextTokens: 1_600 };
  let rows: UIMessage[] = [user];
  for (const start of [1, 51, 101]) {
    if (start === 101) rows.push({ ...user, content: 'Only check decimals', id: 'new-question' });
    for (let i = start; i < start + 50; i += 10) {
      rows.push(...coreMessagesToContextMessages(readSteps(i)));
    }
    const result = await maybeGenerateContextCheckpoint(settings, rows, true);
    expect(result).not.toBeNull();
    const marker = result!.message;
    rows = [marker, ...rows.slice(result!.insertIndex)];
    const log = buildEffectiveContextMessages(rows);
    expect(measureWireTokens(log)).toBeLessThanOrEqual(1440);
    expect(log.slice(1).map(m => m.role)).toEqual(['assistant', 'tool']);
    const task = start === 101 ? 'Only check decimals' : user.content;
    expect(marker.contextCheckpoint!.summary.split(task)).toHaveLength(2);
    expect(log[0].content).not.toContain('Q: …');
    expect(log[1].toolCalls![0].id).toBe(String(start + 49));
    expect(log[2].toolResult!.toolCallId).toBe(String(start + 49));
  }
});

it('keeps room for the live system prompt, tools and reply without splitting a group', async () => {
  const settings = { ...normalizeSettings({ lang: 'en', fastModelEnabled: false, compactionModel: 'fast' }),
    maxContextTokens: 6_000 };
  const config = createContextCompactionHandler(settings, 'openai', 's');
  const log: IMessage[] = [buildSessionBootstrapMessage('guide'), user, ...readSteps(1)];
  const turn = { signal: new AbortController().signal, userMessageId: user.id, reservedTokens: 3_600 };
  const result = await config.handler(log, 'token-limit', turn);
  expect(result).not.toBeNull();
  expect(measureWireTokens(result!.messages) + turn.reservedTokens).toBeLessThanOrEqual(config.maxContextTokens);
  expect(result!.messages.slice(2).map(m => m.role)).toEqual(['assistant', 'tool']);
  expect(result!.messages.at(-1)?.toolResult?.toolCallId).toBe('10');
});
