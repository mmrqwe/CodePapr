import { beforeAll, expect, it, vi } from 'vitest';
import {
  createHeadlessCompaction, runSubagentSession, SUBAGENT_WALL_CLOCK_TIMEOUT_MS, SUMMARY_INPUT_RATIO,
  ToolRegistry, withTaskSlot, type AgentDefinition,
} from '@codepapr/core';
import { buildUiTaskToolContext } from '../store/internals/agentFactory';
import { normalizeSettings } from '../store/internals/settingsNormalizer';
import { toWorkerAgentSettings } from '../store/internals/workerSettings';
import { registerUiTaskTool, runSubagent } from '../tools/uiTaskTool';
import { startAgentRuntime } from './agentRuntimeLoop';
import { buildSubagentContext } from './subagentContext';
import type { AgentWorkerToMainMessage, MainToAgentWorkerMessage } from './agentWorkerProtocol';

vi.mock('@codepapr/core', async original => {
  const core = await original<typeof import('@codepapr/core')>();
  return { ...core, runSubagentSession: vi.fn(core.runSubagentSession), withTaskSlot: vi.fn(core.withTaskSlot) };
});

const windows = { primary: 200_000, fast: 12_000, mentor: 32_000 };
const settings = normalizeSettings({
  modelProfiles: Object.entries(windows).map(([id, maxContextTokens]) => ({
    id, name: id, apiMode: 'custom', apiFormat: 'openai', model: 'shared-id',
    maxTokens: 1000, apiKey: id + '-fixture', baseURL: 'https://opencode.ai/' + id + '/v1',
    maxContextTokens,
  })),
  primaryProfileId: 'primary', fastProfileId: 'fast', mentorProfileId: 'mentor',
  fastModelEnabled: true, mentorEnabled: true, agentToolProfile: 'default',
  toolContextDefaultMode: 'auto', toolContextOverrides: { read: 'summary' },
});

function stream(delta: unknown, finish_reason = 'stop') {
  const payload = { id: 'fixture', choices: [{ index: 0, delta, finish_reason }] };
  return new Response('data: ' + JSON.stringify(payload) + '\n\ndata: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}
const fetch = vi.fn<typeof globalThis.fetch>(async () => stream({ content: 'done' }));
const messages: AgentWorkerToMainMessage[] = [];
let deliver!: (message: MainToAgentWorkerMessage) => void;
beforeAll(() => {
  startAgentRuntime({ fetch, subscribe: fn => { deliver = fn; }, postMessage: m => messages.push(m) });
});

it('uses the primary window for old workers that only provided one context limit', () => {
  const legacy = toWorkerAgentSettings(settings);
  delete legacy.subagentContextTokens;
  expect(buildSubagentContext(legacy, 'fast', 'task').compaction?.windowTokens).toBe(windows.primary);
});

it('uses the actual parent timeout for main-thread task admission', async () => {
  vi.clearAllMocks();
  const context = buildUiTaskToolContext(settings, '/fixture', {
    agentDefinitions: [{ name: 'reader', mode: 'subagent', description: 'Read notes', prompt: 'Read notes.' }],
  }, {}, 'queue')!;
  const registry = new ToolRegistry();
  registerUiTaskTool(registry, context);
  const signal = new AbortController().signal;
  await registry.execute('task', { agent: 'reader', prompt: 'Read.' }, { signal, timeoutMs: 320 });
  expect(withTaskSlot).toHaveBeenCalledExactlyOnceWith(expect.any(Function), signal, 320);
});

it.each(['worker', 'main'])('charges a nested %s summary to the actual compactor tier', async kind => {
  vi.clearAllMocks();
  const onRequestUsage = vi.fn();
  const delegated = { ...settings, compactionModel: 'fast' as const };
  const session = kind === 'worker'
    ? buildSubagentContext(toWorkerAgentSettings(delegated), 'mentor', 'run', 'parent', 'en', onRequestUsage)
    : buildUiTaskToolContext(delegated, '/fixture', {
      agentDefinitions: [{ name: 'reader', mode: 'subagent', description: 'Read notes', prompt: 'Read notes.' }],
    }, {}, 'parent')!.sessionConfig('mentor', 'run', onRequestUsage);
  const summary = createHeadlessCompaction({ ...session.compaction!, windowTokens: 2_000, lang: 'en' });
  fetch.mockResolvedValueOnce(new Response('data: ' + JSON.stringify({
    id: 'summary', choices: [{ index: 0, delta: { content: 'older steps' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 216, completion_tokens: 12 },
  }) + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } }));
  const result = await summary.handler([
    { id: 'checkpoint', role: 'user', content: 'prior steps '.repeat(2_000), timestamp: 0, metadata: { contextCheckpoint: true } },
    { id: 'first', role: 'user', content: 'first question', timestamp: 1 },
    { id: 'answer', role: 'assistant', content: 'answer', timestamp: 2 },
    { id: 'last', role: 'user', content: 'last question', timestamp: 3 },
  ], 'token-limit');
  expect(fetch).toHaveBeenCalledOnce();
  expect(String(fetch.mock.calls[0][0])).toContain('/fast/');
  expect(result?.messages[0].content).toContain('older steps');
  expect(onRequestUsage).toHaveBeenCalledExactlyOnceWith('fast',
    expect.objectContaining({ calls: 1, newInputTokens: 216, outputTokens: 12 }));
});

it.each(['worker', 'main'])('uses the actual subagent tier, tool policy and separate gateway sessions on %s', async runtime => {
  vi.clearAllMocks();
  const definitions: AgentDefinition[] = ['shared-id', 'fast', 'mentor', 'fast'].map((model, i) => ({
    name: 'reader' + i, mode: 'subagent', prompt: 'Read notes.', description: 'Read notes', model,
  }));
  const sessionId = 'parent';
  if (runtime === 'worker') {
    fetch.mockResolvedValueOnce(stream({ tool_calls: definitions.map(({ name }, index) => ({
      index, id: 'call-' + index, type: 'function',
      function: { name: 'task', arguments: JSON.stringify({ agent: name, prompt: name }) },
    })) }, 'tool_calls'));
    deliver({ type: 'chat', payload: {
      requestId: 'stream', sessionId, workspacePath: '/fixture', messages: [], model: settings.model,
      providerName: 'openai', settings: structuredClone(toWorkerAgentSettings(settings)),
      systemPrompt: 'test', userInput: 'hello', runtime: { agentDefinitions: definitions },
      toolDefinitions: [], parameters: { temperature: 0, topP: 1, maxTokens: 20, thinkingEnabled: false, reasoningEffort: '' },
    } });
    await vi.waitFor(() => expect(messages.some(m => m.type === 'result')).toBe(true));
    expect(fetch).toHaveBeenCalledTimes(definitions.length + 2);
    expect(vi.mocked(withTaskSlot).mock.calls.map(call => call[2]))
      .toEqual(definitions.map(() => SUBAGENT_WALL_CLOCK_TIMEOUT_MS));
  } else {
    const context = buildUiTaskToolContext(settings, '/fixture', { agentDefinitions: definitions }, {}, sessionId)!;
    await Promise.all(definitions.map(definition => runSubagent(context, definition, definition.name)));
    expect(fetch).toHaveBeenCalledTimes(definitions.length);
  }

  const children = vi.mocked(runSubagentSession).mock.calls.map(([deps]) => deps);
  expect(children.map(child => child.exec.tier).sort()).toEqual(['fast', 'fast', 'mentor', 'primary']);
  expect.soft(children.map(child => child.compaction?.windowTokens)).toEqual(children.map(child => windows[child.exec.tier]));
  expect.soft(children.every(child => child.compaction?.summaryInputTokens === windows.fast * SUMMARY_INPUT_RATIO)).toBe(true);
  expect.soft(children.every(child => child.toolContextConfig?.defaultMode === 'auto'
    && child.toolContextConfig.overrides?.read === 'summary')).toBe(true);

  const childCalls = runtime === 'worker' ? fetch.mock.calls.slice(1, -1) : fetch.mock.calls;
  const sessions = childCalls.map(([, options]) => new Headers(options?.headers).get('x-opencode-session'));
  expect(new Set(sessions).size).toBe(definitions.length);
  expect(sessions.every(id => id?.startsWith(sessionId + ':subagent:'))).toBe(true);
  expect(childCalls.map(([url]) => new URL(String(url)).pathname.split('/')[1]).sort())
    .toEqual(['fast', 'fast', 'mentor', 'primary']);
});
