import { afterEach, expect, it, vi } from 'vitest';
import { estimateTokens } from '@codepapr/common';
import { runSubagentSession, SUMMARY_INPUT_RATIO } from '@codepapr/core';
import { buildSessionBootstrapMessage, createContextCompactionHandler } from '../../agent/compactionHandler';
import {
  buildEffectiveContextMessages, checkpointBodyFromLog, measureWireTokens, renderContextCheckpointContent,
} from '../../utils/contextCompaction';
import { normalizeSettings } from './settingsNormalizer';
import { maybeGenerateContextCheckpoint } from './contextCheckpoint';
import { chatCompactionSettings, toWorkerAgentSettings } from './workerSettings';
import type { Lang, UIMessage } from './types';

vi.mock('@codepapr/core', async original => ({
  ...await original<typeof import('@codepapr/core')>(),
  runSubagentSession: vi.fn(async () => ({ content: 'summary', steps: [], tier: 'fast', toolInvocations: [] })),
}));
afterEach(() => vi.clearAllMocks());

const history = Array.from({ length: 10 }, (_, i): UIMessage[] => [
  { id: 'u' + i, role: 'user', timestamp: i * 2 + 1, content: 'Question ' + i + ' '.repeat(10) + 'q'.repeat(600) },
  { id: 'a' + i, role: 'assistant', timestamp: i * 2 + 2, content: 'Conclusion ' + i + 'a'.repeat(1600) },
]).flat();
const body = 'Important decision.\n' + 'Earlier evidence.\n'.repeat(60) + 'KEEP THE EARLY CONCLUSION';
const staleDigest = 'OLD ACTIVE TASK 17';
const intro: UIMessage[] = [
  { id: 'greeting', role: 'user', content: 'Hi', timestamp: 0 },
  { id: 'reply', role: 'assistant', content: 'Hello', timestamp: 1 },
];

it('keeps the longest shrinking tail when a greeting alone would grow the checkpoint', async () => {
  const turns = history.slice(0, 10).map(message => ({ ...message }));
  const content = vi.fn(() => '完整结果');
  turns[3].toolInvocations = [{
    id: 'read', name: 'read', arguments: { relativePath: '文档.md' }, status: 'success',
    get contextContent() { return content(); },
  }];
  const rows = [...intro, ...turns];
  const result = await maybeGenerateContextCheckpoint(normalizeSettings({}), rows, true, undefined, undefined,
    { trigger: 'provider-overflow' });
  expect(result?.insertIndex).toBe(4);
  expect(content).toHaveBeenCalledOnce();
  const payload = result!.message.contextCheckpoint!;
  expect(payload.renderedContent).toContain('Hi');
  expect(payload.renderedContent).toContain('Question 0');
  expect(payload.renderedContent).not.toContain('Question 1');
  expect(payload.retainedTailStartMessageId).toBe('u1');
  expect(payload.tokenStats!.estimatedTokensAfter).toBeLessThan(payload.tokenStats!.estimatedTokensBefore);
  const active = buildEffectiveContextMessages([result!.message, ...rows.slice(result!.insertIndex)]);
  expect(active.filter(m => m.toolCalls?.[0]?.id === 'read')).toHaveLength(1);
  expect(active.filter(m => m.toolResult?.toolCallId === 'read' && m.content === '完整结果')).toHaveLength(1);
  expect(runSubagentSession).not.toHaveBeenCalled();
});

it('does not escalate a tiny forced checkpoint to a paid summary', async () => {
  const rows = [...intro, { id: 'new', role: 'user' as const, content: 'Go', timestamp: 3 }];
  expect(await maybeGenerateContextCheckpoint(normalizeSettings({}), rows, true)).toBeNull();
  expect(runSubagentSession).not.toHaveBeenCalled();
});

function prior(lang: Lang): UIMessage {
  return {
    id: 'cp', role: 'assistant', content: '', timestamp: 1, synthetic: true, hidden: true,
    contextCheckpoint: {
      version: 4, summary: body, renderedContent: renderContextCheckpointContent(body, lang, staleDigest),
      modelName: 'local', modelTier: 'local', generatedAt: 1, sourceMessageCount: 4, sourceChars: 4000,
      todoDigest: staleDigest,
    },
  };
}

it.each(['en', 'zh-CN', 'zh-TW'] as const)('carries the %s summary once without a stale task list', async lang => {
  const settings = normalizeSettings({ lang: 'en', maxContextTokens: 200_000 });
  const result = await maybeGenerateContextCheckpoint(settings, [prior(lang), ...history], true);
  const checkpoint = result!.message.contextCheckpoint!;
  expect(checkpoint.summary.startsWith(body)).toBe(true);
  expect(checkpoint.renderedContent).not.toContain(staleDigest);
  expect(checkpoint.tokenStats?.estimatedTokensBefore)
    .toBeGreaterThan(estimateTokens(prior(lang).contextCheckpoint!.renderedContent));
});

it.each(['en', 'zh-CN', 'zh-TW'] as const)('restores the %s checkpoint body and counts the preceding bootstrap exactly once', async lang => {
  const checkpoint = prior(lang);
  const bootstrap = buildSessionBootstrapMessage('memory '.repeat(500));
  const messages = [bootstrap, ...buildEffectiveContextMessages([checkpoint, ...history])];
  const commit = vi.fn();
  const handler = createContextCompactionHandler(normalizeSettings({ lang: 'en' }), 'openai', 'fixture', undefined, undefined, commit);
  const compacted = await handler.handler(messages);
  const next = compacted!.messages.find(m => m.metadata?.contextCheckpoint === true);
  expect(next?.content).toContain(body);
  expect(next?.content).not.toContain(staleDigest);
  expect(commit.mock.calls[0][0].sourceMessageIds[0]).toBe('u0');
  expect(commit.mock.calls[0][0].checkpointMessage.contextCheckpoint.sourceStartMessageId).toBe('u0');
  expect(compacted!.messages[0]).toEqual(messages[0]);
  const original = await maybeGenerateContextCheckpoint(normalizeSettings({ lang: 'en' }), [checkpoint, ...history], true);
  const before = original!.message.contextCheckpoint!.tokenStats!.estimatedTokensBefore;
  expect(commit.mock.calls[0][0].checkpointMessage.contextCheckpoint.tokenStats.estimatedTokensBefore)
    .toBe(before + measureWireTokens([bootstrap]));
  expect(checkpointBodyFromLog(renderContextCheckpointContent(body, lang))).toBe(body);
  expect(checkpointBodyFromLog('legacy\nsummary')).toBe('legacy\nsummary');
});

it('does not revisit an archived prefix to find the next retained boundary', async () => {
  const archived = vi.fn();
  const marker = new Proxy(history[0], {
    get(target, property, receiver) {
      archived(property);
      return Reflect.get(target, property, receiver);
    },
  });
  const result = await maybeGenerateContextCheckpoint(normalizeSettings({}), [history[1], marker, prior('en'), ...history], true);
  expect(result!.insertIndex).toBe(13);
  expect(archived).not.toHaveBeenCalled();
});

it.each(['main', 'worker'])('bounds secondary summary input by the selected model on %s', async runtime => {
  const settings = normalizeSettings({
    modelProfiles: ['primary', 'fast', 'mentor'].map((id, i) => ({
      id, name: id, model: 'same', apiMode: 'custom', apiFormat: 'openai',
      apiKey: id + '-fixture', baseURL: 'https://' + id + '.example.test/v1', maxTokens: 512,
      maxContextTokens: [40_000, 2_000, 12_000][i],
    })),
    primaryProfileId: 'primary', fastProfileId: 'fast', mentorProfileId: 'mentor',
    fastModelEnabled: true, compactionModel: 'fast', lang: 'en',
  });
  const active = chatCompactionSettings(runtime === 'main' ? settings : toWorkerAgentSettings(settings), 12_000);
  const many = Array.from({ length: 10 }, (_, i) => history.map(m => ({ ...m, id: i + '-' + m.id }))).flat();
  const result = await maybeGenerateContextCheckpoint(active, many, true);
  expect(result?.modelTier).toBe('fast');
  expect(runSubagentSession).toHaveBeenCalledTimes(1);
  const prompt = vi.mocked(runSubagentSession).mock.calls[0][0].prompt;
  expect(estimateTokens(prompt)).toBeLessThanOrEqual(2_000 * SUMMARY_INPUT_RATIO);
  expect(prompt).toContain('Question 8');
});
