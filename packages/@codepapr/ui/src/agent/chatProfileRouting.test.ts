import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { normalizeSettings, useAgentStore, type UIMessage } from '../store/agentStore';
import { createAgent, createMainThreadAgent } from '../store/internals/agentFactory';
import { maybeGenerateContextCheckpoint } from '../store/internals/contextCheckpoint';
import { useToastStore } from '../store/toastStore';
import { getTranslation } from '../utils/i18n';
import { waitForAllProjectStateSaves } from '../utils/projectStorage';
import { startAgentRuntime } from './agentRuntimeLoop';
import type { MainToAgentWorkerMessage } from './agentWorkerProtocol';
import { createContextCompactionHandler } from './compactionHandler';

const runtime = vi.hoisted(() => ({ useWorker: false }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../store/internals/providerFactory', async original => ({
  ...await original<typeof import('../store/internals/providerFactory')>(),
  shouldUseSidecarAgentRuntime: () => false,
  shouldUseWorkerAgentRuntime: () => runtime.useWorker,
}));
vi.mock('../store/internals/memoryTurnPipeline', () => ({
  runPreCompactCurator: vi.fn(), scheduleDeliveryCuratorForTurn: vi.fn(),
}));
vi.mock('../store/internals/contextCheckpoint', () => ({ maybeGenerateContextCheckpoint: vi.fn(async () => null) }));
vi.mock('./compactionHandler', async original => {
  const actual = await original<typeof import('./compactionHandler')>();
  return { ...actual, createContextCompactionHandler: vi.fn(actual.createContextCompactionHandler) };
});
vi.mock('../store/internals/contextSurfaceStore', async original => ({
  ...await original<typeof import('../store/internals/contextSurfaceStore')>(),
  maintainContextSurface: vi.fn(), getContextSurfaceCached: vi.fn(async () => null),
}));

const get = useAgentStore.getState;
let deliver!: (message: MainToAgentWorkerMessage) => void;
const port: { worker?: FixtureWorker } = {};
class FixtureWorker extends EventTarget {
  constructor() { super(); port.worker = this; }
  postMessage(message: MainToAgentWorkerMessage) {
    const copy = structuredClone(message);
    queueMicrotask(() => deliver(copy));
  }
  terminate() { if (port.worker === this) port.worker = undefined; }
}

function completion(claude: boolean) {
  const chunks = claude ? [
    { type: 'message_start', message: { id: 'fixture', usage: { input_tokens: 24, output_tokens: 0 } } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ].map(chunk => 'event: ' + chunk.type + '\ndata: ' + JSON.stringify(chunk) + '\n\n').join('') :
    'data: ' + JSON.stringify({
      id: 'fixture', choices: [{ index: 0, delta: { content: 'done' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 24, completion_tokens: 5 },
    }) + '\n\ndata: [DONE]\n\n';
  return new Response(chunks, { headers: { 'Content-Type': 'text/event-stream' } });
}
const fetch = vi.fn<typeof globalThis.fetch>(async url => completion(String(url).endsWith('/messages')));
beforeAll(() => {
  startAgentRuntime({
    fetch, subscribe: handler => { deliver = handler; },
    postMessage: message => port.worker?.dispatchEvent(new MessageEvent('message', { data: structuredClone(message) })),
  });
});
beforeEach(() => {
  vi.stubGlobal('Worker', FixtureWorker);
  vi.stubGlobal('fetch', fetch);
  vi.clearAllMocks();
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === 'save_message_batch') return { revision: 'saved' };
    if (command === 'delete_session') return { restoreRevision: 'deleted' };
    if (command === 'read_image_file') return { path: 'shot.png', mediaType: 'image/png', data: 'aW1hZ2U=', bytes: 5 };
    if (command === 'save_chat_image') return { path: '.CodePapr/chat-images/fixture.png' };
    const path = (args as { relativePath?: string })?.relativePath;
    const slot = path?.match(/select-(fast|mentor|primary|custom)\.md$/)?.[1];
    if (command === 'read_text_file' && slot) {
      return { content: '---\nmodel: ' + (slot === 'custom' ? 'arbitrary-id' : slot) + '\n---\nrepeat the answer' };
    }
    if (command === 'read_text_file' && path === 'notes.txt') {
      return { path, content: 'note', bytes: 4, totalLines: 1, startLine: 1, endLine: 1,
        truncatedByRange: false, truncatedByBytes: false };
    }
    return null;
  });
  const modelProfiles = ['primary', 'fast', 'mentor'].map((id, index) => ({
    id, name: id, apiMode: 'custom' as const, apiFormat: id === 'mentor' ? 'claude' as const : 'openai' as const,
    apiKey: id + '-fixture', model: 'shared-id', baseURL: 'https://' + id + '.example.test/v1',
    maxTokens: (index + 1) * 1000, maxContextTokens: 100_000 + index * 10_000,
    temperature: [0.3, 0, 0.6][index], extraHeaders: { 'X-Fixture-Slot': id },
  }));
  const settings = normalizeSettings({
    modelProfiles, primaryProfileId: 'primary', fastProfileId: 'fast', mentorProfileId: 'mentor',
    fastModelEnabled: true, mentorEnabled: true, agentToolProfile: 'minimal',
  });
  const messages: UIMessage[] = [
    { id: 'u1', role: 'user', content: 'previous question', timestamp: 1 },
    { id: 'a1', role: 'assistant', content: '', timestamp: 2, toolInvocations: [{
      id: 'read-1', name: 'read', arguments: { path: 'notes.txt' }, status: 'success',
      contextContent: 'restored tool result', output: 'long UI-only output',
    }] },
    { id: 'a2', role: 'assistant', content: 'previous reply', timestamp: 3 },
  ];
  useAgentStore.setState({
    ...useAgentStore.getInitialState(), settings, workspacePath: '/fixture',
    sessions: [{ id: 'session', name: 'test', provider: 'openai', model: 'shared-id', createdAt: 1, updatedAt: 1 }],
    activeSessionId: 'session', messages, sessionMessages: { session: messages },
  });
});
afterEach(async () => {
  get().closeWorkspace();
  await waitForAllProjectStateSaves();
  vi.unstubAllGlobals();
});

it.each(['worker', 'main'])('skips the project graph on ordinary %s messages and context previews', async kind => {
  runtime.useWorker = kind === 'worker';
  await get().sendMessage('hello');
  await get().sendMessage('continue');
  await get().computeContextSnapshot();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(invoke).not.toHaveBeenCalledWith('load_projectgraph_cache', expect.anything());
});

it('loads a graph summary only when the main-thread task consumes it and reuses it for this session', async () => {
  runtime.useWorker = false;
  const graph = { files: [{ path: 'src/图谱入口.ts', entryPoint: true }], nodes: [],
    summary: { files: 1, symbols: 0, imports: 0, reexports: 0, entryPoints: 1, truncated: false } };
  const fallback = vi.mocked(invoke).getMockImplementation()!;
  vi.mocked(invoke).mockImplementation(async (command, ...args) =>
    command === 'load_projectgraph_cache' ? JSON.stringify({ projectGraph: graph }) : fallback(command, ...args));
  useAgentStore.setState({
    settings: { ...get().settings, agentToolProfile: 'default' },
    _agentDefinitions: [{ name: 'reader', description: 'Read notes', mode: 'subagent', model: 'fast', prompt: 'Read notes.' }],
  });
  await get().sendMessage('hello');
  expect(invoke).not.toHaveBeenCalledWith('load_projectgraph_cache', expect.anything());
  for (const task of ['first', 'second']) {
    fetch.mockResolvedValueOnce(toolReply('task', { agent: 'reader', prompt: task }));
    await get().sendMessage(task);
  }
  const calls = vi.mocked(invoke).mock.calls.filter(([command]) => command === 'load_projectgraph_cache');
  expect(calls).toEqual([['load_projectgraph_cache', { workspacePath: '/fixture' }]]);
  const bodies = fetch.mock.calls.map(([, args]) => String(args?.body).includes('src/图谱入口.ts'));
  expect(bodies).toEqual([false, false, true, false, false, true, false]);
});

it.each(['worker', 'main'])('routes same-name profiles and restored tool pairs through the %s runtime', async kind => {
  runtime.useWorker = kind === 'worker';
  const inputs = ['first', '/select-fast', '/select-mentor', '/select-primary', '/select-custom'];
  for (const command of inputs) await get().sendMessage(command);
  const slots = ['primary', 'fast', 'mentor', 'primary', 'primary'];
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).hostname.split('.')[0])).toEqual(slots);
  fetch.mock.calls.forEach(([url, options], index) => {
    const slot = slots[index];
    const headers = new Headers(options?.headers);
    const body = JSON.parse(String(options?.body));
    expect(headers.get('X-Fixture-Slot')).toBe(slot);
    expect(headers.get(slot === 'mentor' ? 'x-api-key' : 'authorization')).toContain(slot + '-fixture');
    expect(String(url).endsWith(slot === 'mentor' ? '/messages' : '/chat/completions')).toBe(true);
    expect(body.model).toBe(index === 4 ? 'arbitrary-id' : 'shared-id');
    expect(body.max_tokens).toBe([1000, 2000, 3000, 1000, 1000][index]);
    expect(body.temperature).toBe([0.3, 0, 0.6, 0.3, 0.3][index]);
    const history = JSON.stringify(body.messages);
    expect(history.match(/restored tool result/g)).toHaveLength(1);
    expect(history.match(/read-1/g)).toHaveLength(2);
    expect(history).not.toContain('long UI-only output');
  });
  expect(get().messages.filter(m => m.content === 'done').map(m => m.modelTier)).toEqual(slots);
  const { primary, fast, mentor } = get().conversationStats;
  expect([primary.calls, fast.calls, mentor.calls]).toEqual([3, 1, 1]);
});

it.each(['worker', 'main'])('uses the selected context window inside and between %s turns', async kind => {
  runtime.useWorker = kind === 'worker';
  for (const command of ['/select-fast', '/select-mentor', '/select-primary']) await get().sendMessage(command);
  const windows = [110_000, 120_000, 100_000];
  expect(vi.mocked(createContextCompactionHandler).mock.calls.map(([s]) => s.maxContextTokens)).toEqual(windows);
  expect(vi.mocked(maybeGenerateContextCheckpoint).mock.calls.map(([s]) => s.maxContextTokens)).toEqual(windows);
  expect(get().settings.maxContextTokens).toBe(100_000);
});

it.each(['worker', 'main'])('uses the actual %s profile for vision tools and prompt guidance on fallback', async kind => {
  runtime.useWorker = kind === 'worker';
  for (const sharedId of [true, false]) {
    const settings = get().settings;
    const modelProfiles = settings.modelProfiles.map(profile => ({
      ...profile,
      model: !sharedId && profile.id === 'fast' ? 'text-only-fast' : 'shared-id',
      multimodalEnabled: profile.id === 'primary',
    }));
    useAgentStore.setState({ settings: normalizeSettings({ ...settings, modelProfiles, agentToolProfile: 'default' }) });
    fetch.mockClear();
    fetch.mockResolvedValueOnce(Response.json({ error: { message: 'model unavailable' } }, { status: 404 }));
    await get().sendMessage('/select-fast');
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).hostname.split('.')[0])).toEqual(['fast', 'primary']);
    const observed = fetch.mock.calls.map(([, init]) => {
      const { tools, messages } = JSON.parse(String(init?.body));
      const system = messages.filter((message: { role: string }) => message.role === 'system');
      return {
        tool: tools.some((item: { function: { name: string } }) => item.function.name === 'read_image'),
        prompt: JSON.stringify(system).includes('read_image'),
      };
    });
    expect.soft(observed, sharedId ? 'same model ID' : 'different model IDs').toEqual([
      { tool: false, prompt: false },
      { tool: true, prompt: true },
    ]);
  }
});

function enableFastVision() {
  const settings = get().settings;
  const profiles = settings.modelProfiles.map(profile => ({ ...profile, multimodalEnabled: profile.id === 'fast' }));
  useAgentStore.setState({ settings: normalizeSettings({ ...settings, modelProfiles: profiles }) });
  return profiles;
}

function visionReply() {
  return Response.json({
    id: 'image-description',
    choices: [{ index: 0, message: { role: 'assistant', content: 'green button' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 107, prompt_tokens_details: { cached_tokens: 7 }, completion_tokens: 4 },
  });
}

function toolReply(name: string, args: Record<string, string>, usage?: { prompt_tokens: number; completion_tokens: number }) {
  const call = { index: 0, id: name + '-call', type: 'function', function: { name, arguments: JSON.stringify(args) } };
  const chunk = { id: 'fixture', choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: 'tool_calls' }], usage };
  return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

it.each(['main', 'worker'])('keeps a quiet %s tool alive past the store idle timeout', async kind => {
  runtime.useWorker = kind === 'worker';
  const rpc = vi.mocked(invoke);
  const original = rpc.getMockImplementation()!;
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const entered = vi.fn();
  rpc.mockImplementation(async (command, args) => {
    if (command === 'read_text_file' && (args as { relativePath?: string })?.relativePath === 'notes.txt') {
      entered();
      await wait;
    }
    return original(command, args);
  });
  fetch.mockResolvedValueOnce(toolReply('read', { path: 'notes.txt' }));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  useAgentStore.setState({ settings: { ...get().settings, toolIpcTimeoutMs: 600_000 } });
  const task = get().sendMessage('read notes');
  try {
    await vi.advanceTimersByTimeAsync(200);
    expect(entered).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(331_000);
    expect(get().isLoading).toBe(true);
    expect(get()._agent?.hasInflightToolExecutions?.()).toBe(true);
    release();
    await vi.advanceTimersByTimeAsync(100);
    await task;
    expect(get().messages.at(-1)?.content).toBe('done');
    expect(get()._agent?.hasInflightToolExecutions?.()).toBe(false);
  } finally {
    release();
    await vi.advanceTimersByTimeAsync(200);
    vi.useRealTimers();
    await task;
  }
});

it('aborts image offload when stopped before the main model starts', async () => {
  runtime.useWorker = true;
  enableFastVision();
  fetch.mockImplementationOnce(async () => {
    get().cancelMessage();
    return visionReply();
  });
  await get().sendMessage('look', undefined, 'agent', [{ mediaType: 'image/png', data: 'aW1hZ2U=' }]);
  expect(fetch.mock.calls).toHaveLength(1);
  expect(String(fetch.mock.calls[0][0])).toContain('fast.example.test');
  expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
  expect(get().isLoading).toBe(false);
});

it('counts a completed image description on the fast profile once', async () => {
  runtime.useWorker = true;
  enableFastVision();
  fetch.mockResolvedValueOnce(visionReply());
  await get().sendMessage('look', undefined, 'agent', [{ mediaType: 'image/png', data: 'aW1hZ2U=' }]);
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).hostname.split('.')[0])).toEqual(['fast', 'primary']);
  expect(String(fetch.mock.calls[1][1]?.body)).toContain('green button');
  expect(get().conversationStats.primary.calls).toBe(1);
  expect(get().conversationStats.fast).toMatchObject({
    calls: 1, totalInput: 100, totalOutput: 4, totalCacheRead: 7, rounds: 0,
  });
});

it.each(['worker', 'main'])('charges a tool image description only to its owning %s conversation', async kind => {
  runtime.useWorker = kind === 'worker';
  enableFastVision();
  useAgentStore.setState({ settings: { ...get().settings, agentToolProfile: 'default' } });
  fetch.mockResolvedValueOnce(toolReply('read_image', { path: 'shot.png' })).mockResolvedValueOnce(visionReply());
  await get().sendMessage('look at shot.png');
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).hostname.split('.')[0]))
    .toEqual(['primary', 'fast', 'primary']);
  expect(String(fetch.mock.calls[2][1]?.body)).toContain('green button');
  await get().sendMessage('next');
  expect(get().conversationStats.fast).toMatchObject({
    calls: 1, totalInput: 100, totalOutput: 4, totalCacheRead: 7, rounds: 0,
  });
});

it.each(['worker', 'main'])('runs first-level explore at depth 1 on the selected primary profile (%s)', async kind => {
  runtime.useWorker = kind === 'worker';
  useAgentStore.setState({
    settings: { ...get().settings, agentToolProfile: 'default', exploreModelTier: 'primary', exploreMaxDepth: 1 },
    _agentDefinitions: [{
      name: 'explore', description: 'Read notes', mode: 'subagent', model: 'fast', prompt: 'Read notes.',
    }],
  });
  fetch.mockResolvedValueOnce(toolReply('task', { agent: 'explore', prompt: 'Summarize the notes.' }));
  await get().sendMessage('delegate');
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).hostname.split('.')[0]))
    .toEqual(['primary', 'primary', 'primary']);
  expect(get().conversationStats.primary).toMatchObject({ calls: 3, rounds: 1 });
  expect(get().conversationStats.fast.calls).toBe(0);
});

it.each(['worker', 'main'])('keeps native images for a fast subagent under a text-only %s parent', async kind => {
  runtime.useWorker = kind === 'worker';
  enableFastVision();
  useAgentStore.setState({
    settings: { ...get().settings, agentToolProfile: 'default' },
    _agentDefinitions: [{
      name: 'reader', description: 'Read images', mode: 'subagent', model: 'fast', prompt: 'Read images.',
      tools: { read_image: true },
    }],
  });
  fetch.mockResolvedValueOnce(toolReply('task', { agent: 'reader', prompt: 'Read the image.' }))
    .mockResolvedValueOnce(toolReply('read_image', { path: 'shot.png' }));
  await get().sendMessage('delegate');
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).hostname.split('.')[0]))
    .toEqual(['primary', 'fast', 'fast', 'primary']);
  expect(String(fetch.mock.calls[2][1]?.body)).toContain('data:image/png;base64,aW1hZ2U=');
  expect(get().conversationStats.fast.calls).toBe(2);
  expect(get().conversationStats.primary.calls).toBe(2);
});

it.each(['worker', 'main'])('retains a completed task when the following %s request fails or is cancelled', async kind => {
  runtime.useWorker = kind === 'worker';
  useAgentStore.setState({
    settings: { ...get().settings, agentToolProfile: 'default' },
    _agentDefinitions: [{
      name: 'reader', description: 'Read notes', mode: 'subagent', model: 'fast', prompt: 'Read notes.',
    }],
  });
  for (const stop of [false, true]) {
    fetch.mockResolvedValueOnce(toolReply('task', { agent: 'reader', prompt: 'Read notes.' },
      { prompt_tokens: 42, completion_tokens: 6 }))
      .mockResolvedValueOnce(completion(false))
      .mockImplementationOnce(async () => {
        if (stop) get().cancelMessage();
        return Response.json({ error: { message: 'failure' } }, { status: 401 });
      });
    await get().sendMessage('delegate');
    const count = stop ? 2 : 1;
    expect(get().conversationStats.primary).toMatchObject({ calls: count, totalInput: 42 * count, rounds: 0 });
    expect(get().conversationStats.fast).toMatchObject({ calls: count, totalInput: 24 * count, rounds: 0 });
  }
  await get().sendMessage('next');
  expect(get().conversationStats.primary).toMatchObject({ calls: 3, rounds: 1 });
  expect(get().conversationStats.fast).toMatchObject({ calls: 2, rounds: 0 });
});

it.each(['worker', 'main'])('charges only confirmed requests inside failed and cancelled %s tasks', async kind => {
  runtime.useWorker = kind === 'worker';
  useAgentStore.setState({
    settings: { ...get().settings, agentToolProfile: 'default' },
    _agentDefinitions: [{
      name: 'reader', description: 'Read notes', mode: 'subagent', model: 'fast', prompt: 'Read notes.',
      tools: { read: true },
    }],
  });
  for (const stop of [false, true]) {
    fetch.mockResolvedValueOnce(toolReply('task', { agent: 'reader', prompt: 'Read notes.' }))
      .mockResolvedValueOnce(toolReply('read', { path: 'notes.txt' }, { prompt_tokens: 43, completion_tokens: 9 }))
      .mockImplementationOnce(async () => {
        if (stop) get().cancelMessage();
        return Response.json({ error: { message: 'subagent failed' } }, { status: 401 });
      });
    await get().sendMessage('delegate');
    const calls = stop ? 2 : 1;
    expect(get().conversationStats.fast).toMatchObject({
      calls, totalInput: 43 * calls, totalOutput: 9 * calls, rounds: 0,
    });
  }
  await get().sendMessage('answer directly');
  expect(get().conversationStats.fast.calls).toBe(2);
});

it.each(['worker', 'main'])('keeps both parallel %s child totals when one fails and the parent continues', async kind => {
  runtime.useWorker = kind === 'worker';
  useAgentStore.setState({
    settings: { ...get().settings, agentToolProfile: 'default' },
    _agentDefinitions: [{
      name: 'reader', description: 'Read notes', mode: 'subagent', model: 'fast', prompt: 'Read notes.',
      tools: { read: true },
    }],
  });
  const tool_calls = ['one', 'two'].map((prompt, index) => ({
    index, id: 'reader-' + index, type: 'function',
    function: { name: 'task', arguments: JSON.stringify({ agent: 'reader', prompt }) },
  }));
  const chunk = { id: 'fixture', choices: [{ index: 0, delta: { tool_calls }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 34, completion_tokens: 4 } };
  fetch.mockResolvedValueOnce(new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  })).mockResolvedValueOnce(toolReply('read', { path: 'notes.txt' }, { prompt_tokens: 43, completion_tokens: 9 }))
    .mockResolvedValueOnce(toolReply('read', { path: 'notes.txt' }, { prompt_tokens: 57, completion_tokens: 11 }))
    .mockResolvedValueOnce(Response.json({ error: { message: 'child failed' } }, { status: 401 }))
    .mockResolvedValueOnce(completion(false));
  await get().sendMessage('delegate twice');
  expect(fetch).toHaveBeenCalledTimes(6);
  expect(get().conversationStats.fast).toMatchObject({ calls: 3, totalInput: 124, totalOutput: 25, rounds: 0 });
  expect(get().conversationStats.primary).toMatchObject({ calls: 2, totalInput: 58, totalOutput: 9, rounds: 1 });
});

it.each(['worker', 'main'])('honours the selected profile vision flag and explicit model IDs (%s)', async kind => {
  runtime.useWorker = kind === 'worker';
  const profiles = enableFastVision();
  await get().sendMessage('/select-fast', undefined, 'agent', [{ mediaType: 'image/png', data: 'aW1hZ2U=' }]);
  expect(fetch.mock.calls).toHaveLength(1);
  expect(String(fetch.mock.calls[0][0])).toContain('fast.example.test');
  expect(String(fetch.mock.calls[0][1]?.body)).toContain('data:image/png;base64,aW1hZ2U=');

  // An explicit raw ID goes to the primary endpoint even if it matches another slot.
  const updated = profiles.map(p => p.id === 'fast' ? { ...p, model: 'arbitrary-id' } : p);
  useAgentStore.setState({ settings: normalizeSettings({ ...get().settings, modelProfiles: updated }) });
  await get().sendMessage('/select-custom');
  expect(String(fetch.mock.calls.at(-1)?.[0])).toContain('primary.example.test');
  expect(JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body)).model).toBe('arbitrary-id');
});

it.each(['worker', 'main'])('counts completed tool rounds only once after a later %s request fails', async kind => {
  runtime.useWorker = kind === 'worker';
  fetch.mockResolvedValueOnce(toolReply('read', { path: 'notes.txt' }, { prompt_tokens: 63, completion_tokens: 12 }))
    .mockResolvedValueOnce(toolReply('read', { path: 'other.txt' }, { prompt_tokens: 58, completion_tokens: 11 }))
    .mockResolvedValueOnce(Response.json({ error: { message: 'provider unavailable' } }, { status: 401 }));
  await get().sendMessage('read');
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(get().isLoading).toBe(false);
  expect(get().conversationStats.primary).toMatchObject({ calls: 2, totalInput: 121, totalOutput: 23, rounds: 0 });
  expect(get().sessionConversationStats.session.primary).toEqual(get().conversationStats.primary);
  await get().sendMessage('next');
  expect(get().conversationStats.primary).toMatchObject({ calls: 3, totalInput: 145, totalOutput: 28, rounds: 1 });
});

it.each(['worker', 'main'])('keeps confirmed usage when the user cancels the next %s request', async kind => {
  runtime.useWorker = kind === 'worker';
  fetch.mockResolvedValueOnce(toolReply('read', { path: 'notes.txt' }, { prompt_tokens: 63, completion_tokens: 12 }))
    .mockImplementationOnce(async () => {
      get().cancelMessage();
      return completion(false);
    });
  await get().sendMessage('stop after read');
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(get().conversationStats.primary).toMatchObject({ calls: 1, totalInput: 63, totalOutput: 12, rounds: 0 });
});

it.each(['worker', 'main'])('preserves confirmed %s usage on archive without updating the selected session', async kind => {
  runtime.useWorker = kind === 'worker';
  await get().sendMessage('completed turn');
  get().newSession();
  const second = get().activeSessionId;
  get().selectSession('session');
  fetch.mockResolvedValueOnce(toolReply('read', { path: 'notes.txt' }, { prompt_tokens: 63, completion_tokens: 12 }))
    .mockImplementationOnce(async () => {
      get().selectSession(second!);
      get().archiveSession('session');
      return completion(false);
    });
  await get().sendMessage('read');
  await waitForAllProjectStateSaves();
  expect(get().activeSessionId).toBe(second);
  expect(get().conversationStats.primary.calls).toBe(0);
  expect(get().archivedSessions.some(session => session.id === 'session')).toBe(true);
  expect(get().sessionMessages.session).toBeUndefined();
  const expected = { calls: 2, totalInput: 87, totalOutput: 17, rounds: 1 };
  expect(get().sessionConversationStats.session.primary).toMatchObject(expected);
  const lastStats = vi.mocked(invoke).mock.calls.filter(([cmd, args]) =>
    cmd === 'save_project_meta' && (args as { key?: string }).key === 'session_conversation_stats',
  ).at(-1)?.[1] as { value: string };
  expect(JSON.parse(lastStats.value).session.primary).toMatchObject(expected);
});

it.each(['delete', 'close'])('never reintroduces usage after %s during a request', async action => {
  runtime.useWorker = true;
  fetch.mockResolvedValueOnce(toolReply('read', { path: 'notes.txt' }, { prompt_tokens: 63, completion_tokens: 12 }))
    .mockImplementationOnce(async () => {
      if (action === 'delete') get().deleteSession('session');
      else get().closeWorkspace();
      return completion(false);
    });
  await get().sendMessage('read');
  await waitForAllProjectStateSaves();
  expect(get().sessionConversationStats.session).toBeUndefined();
  expect(get().conversationStats.primary.calls).toBe(0);
});

it.each(['worker', 'main'])('keeps the first %s request on fast when a length continuation falls back to primary', async kind => {
  runtime.useWorker = kind === 'worker';
  const chunk = {
    id: 'fixture', choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: 'length' }],
    usage: { prompt_tokens: 73, completion_tokens: 9 },
  };
  fetch.mockResolvedValueOnce(new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  })).mockResolvedValueOnce(Response.json({ error: { message: 'model unavailable' } }, { status: 404 }));
  await get().sendMessage('/select-fast');
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).hostname.split('.')[0])).toEqual(['fast', 'fast', 'primary']);
  expect(get().conversationStats.fast).toMatchObject({ calls: 1, totalInput: 73, totalOutput: 9, rounds: 0 });
  expect(get().conversationStats.primary).toMatchObject({ calls: 1, totalInput: 24, totalOutput: 5, rounds: 1 });
});

it.each(['worker', 'main'])('counts the final unsuccessful %s response after exhausting empty retries', async kind => {
  runtime.useWorker = kind === 'worker';
  for (let index = 0; index <= 20; index++) {
    const chunk = {
      id: 'empty-' + index, choices: [{ index: 0, delta: { content: '' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 24, completion_tokens: 5 },
    };
    fetch.mockResolvedValueOnce(new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    }));
  }
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const turn = get().sendMessage('retry empty responses');
    // The 20 backoffs total 17.5 minutes. Advance the entire schedule with no wall-clock sleep.
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    await turn;
    expect(fetch).toHaveBeenCalledTimes(21);
    expect(get().conversationStats.primary).toMatchObject({
      calls: 21, totalInput: 21 * 24, totalOutput: 21 * 5, rounds: 0,
    });
  } finally {
    vi.useRealTimers();
  }
});

function enablePrimaryVisionOnly() {
  const settings = get().settings;
  const modelProfiles = settings.modelProfiles.map(profile => ({
    ...profile, multimodalEnabled: profile.id === 'primary',
  }));
  useAgentStore.setState({ settings: normalizeSettings({ ...settings, modelProfiles }) });
  useToastStore.getState().clearToasts();
}

it.each(['worker', 'main'])('warns when the selected %s profile only receives text', async kind => {
  runtime.useWorker = kind === 'worker';
  enablePrimaryVisionOnly();
  await get().sendMessage('/select-fast', undefined, 'agent', [{ mediaType: 'image/png', data: 'aW1hZ2U=' }]);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(String(fetch.mock.calls[0][1]?.body)).not.toContain('data:image/png;base64');
  expect(useToastStore.getState().toasts).toContainEqual(expect.objectContaining({
    variant: 'warning', message: getTranslation(get().settings.lang).visionNoModelWarning,
  }));
});

it.each(['worker', 'main'])('restores the original image for a vision-capable %s fallback only', async kind => {
  runtime.useWorker = kind === 'worker';
  enablePrimaryVisionOnly();
  fetch.mockResolvedValueOnce(Response.json({ error: { message: 'model unavailable' } }, { status: 404 }));
  await get().sendMessage('/select-fast', undefined, 'agent', [{ mediaType: 'image/png', data: 'aW1hZ2U=' }]);
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).hostname.split('.')[0])).toEqual(['fast', 'primary']);
  const images = fetch.mock.calls.map(([, init]) => String(init?.body).split('data:image/png;base64,aW1hZ2U=').length - 1);
  expect(images).toEqual([0, 1]);
  expect(useToastStore.getState().toasts).not.toContainEqual(expect.objectContaining({
    variant: 'warning', message: getTranslation(get().settings.lang).visionNoModelWarning,
  }));
});

it.each(['worker', 'main'])('warns before retrying a failed image request on a text-only primary %s profile', async kind => {
  runtime.useWorker = kind === 'worker';
  enableFastVision();
  useToastStore.getState().clearToasts();
  fetch.mockResolvedValueOnce(Response.json({ error: { message: 'model unavailable' } }, { status: 404 }));
  await get().sendMessage('/select-fast', undefined, 'agent', [{ mediaType: 'image/png', data: 'aW1hZ2U=' }]);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(String(fetch.mock.calls[0][1]?.body)).toContain('data:image/png;base64,aW1hZ2U=');
  expect(String(fetch.mock.calls[1][1]?.body)).not.toContain('data:image/png;base64');
  expect(useToastStore.getState().toasts).toContainEqual(expect.objectContaining({
    variant: 'warning', message: getTranslation(get().settings.lang).visionOffloadFailedWarning,
  }));
});

it.each(['worker', 'main'])('falls back once on a different fast profile with the same model ID (%s)', async kind => {
  runtime.useWorker = kind === 'worker';
  fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'model unavailable' } }), {
    status: 404, headers: { 'Content-Type': 'application/json' },
  }));
  await get().sendMessage('/select-fast');
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).hostname.split('.')[0])).toEqual(['fast', 'primary']);
  expect(get().messages.find(m => m.content === 'done')?.modelTier).toBe('primary');
  expect(get().conversationStats.primary.calls).toBe(1);
  expect(get().conversationStats.fast.calls).toBe(0);
  expect(JSON.stringify(fetch.mock.calls.at(-1)?.[1]?.body).match(/restored tool result/g)).toHaveLength(1);
});

it.each(['worker', 'main'])('keeps fast mid-turn summary usage separate from the %s chat on commit and rejection', async kind => {
  runtime.useWorker = kind === 'worker';
  const settings = { ...get().settings, maxContextTokens: 1_000, compactionModel: 'fast' as const };
  const commit = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('storage busy'));
  const agent = createAgent(settings, 'compactor-' + kind, '/fixture', get().messages, {}, {
    onMidLoopCompactionCommit: commit,
  });
  const stats = { newInputTokens: 92, cacheReadTokens: 3, cacheCreationTokens: 0, outputTokens: 8, calls: 1 };
  try {
    for (const id of ['ok', 'rejected']) {
      vi.mocked(maybeGenerateContextCheckpoint).mockResolvedValueOnce({
        cacheStats: stats, modelTier: 'fast', insertIndex: 3,
        message: {
          id: 'checkpoint-' + id, role: 'assistant', content: '', timestamp: 5, hidden: true, synthetic: true,
          contextCheckpoint: {
            version: 4, summary: 'summary', renderedContent: 'summary', modelName: 'shared-id',
            modelTier: 'fast', sourceMessageCount: 2, sourceChars: 1_000, generatedAt: 5,
          },
        },
      });
      const onStream = vi.fn();
      const response = await agent.chat('x'.repeat(8000), onStream);
      expect(response.cacheStats).toMatchObject({ newInputTokens: 24, outputTokens: 5, calls: 1 });
      expect(response.subagentCacheStatsByTier).toEqual({ fast: stats });
      if (id === 'ok') {
        expect(onStream).toHaveBeenCalledWith(expect.objectContaining({
          type: 'context-compacted', subagentCacheStatsByTier: { fast: stats },
        }));
      } else {
        expect(onStream).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'context-compacted' }));
      }
    }
    expect(commit).toHaveBeenCalledTimes(2);
    const next = await agent.chat('next', () => undefined);
    expect(next.subagentCacheStatsByTier).toBeUndefined();
  } finally {
    agent.destroy();
  }
});

it.each([
  ['worker', 401], ['main', 401], ['worker', 400], ['main', 400],
] as const)('preserves summary cost after rejected commits and %s provider failure %i', async (kind, status) => {
  runtime.useWorker = kind === 'worker';
  const settings = get().settings;
  useAgentStore.setState({ settings: {
    ...settings, maxContextTokens: 1_000, compactionModel: 'fast',
    modelProfiles: settings.modelProfiles.map(p => ({ ...p, maxContextTokens: 1_000 })),
  } });
  const cacheStats = { newInputTokens: 92, cacheReadTokens: 3, cacheCreationTokens: 0, outputTokens: 8, calls: 1 };
  // A context overflow triggers a second, independently billed emergency summary.
  const calls = status === 400 ? 2 : 1;
  for (let i = 0; i < calls; i++) vi.mocked(maybeGenerateContextCheckpoint).mockResolvedValueOnce({
    modelTier: 'fast', cacheStats, insertIndex: 3,
    message: {
      // Duplicate ID: the marker is rejected after the summary has been generated.
      id: 'a1', role: 'assistant', content: '', timestamp: 5, hidden: true, synthetic: true,
      contextCheckpoint: {
        version: 4, summary: 'summary', renderedContent: 'summary', modelName: 'shared-id',
        modelTier: 'fast', sourceMessageCount: 2, sourceChars: 1_000, generatedAt: 5,
      },
    },
  });
  const message = status === 400 ? 'maximum context length exceeded' : 'invalid fixture account';
  fetch.mockResolvedValueOnce(Response.json({ error: { message } }, { status }));
  await get().sendMessage('x'.repeat(8_000));
  expect(maybeGenerateContextCheckpoint).toHaveBeenCalledTimes(calls);
  expect(fetch).toHaveBeenCalledOnce();
  expect(get().messages.some(message => message.role === 'error')).toBe(true);
  expect(get().messages.some(message => message.contextCheckpoint)).toBe(false);
  expect(get().conversationStats.primary.calls).toBe(0);
  expect(get().conversationStats.fast).toMatchObject({ calls, totalInput: 92 * calls, totalOutput: 8 * calls, rounds: 0 });
});

it('cancels an in-flight main-thread summary when the user stops generation', async () => {
  const agent = createMainThreadAgent({ ...get().settings, maxContextTokens: 1_000 }, 'cancel', '/fixture');
  const checkpoint = vi.mocked(maybeGenerateContextCheckpoint);
  checkpoint.mockImplementationOnce(async () => {
    agent.cancel();
    return null;
  });
  try {
    await expect(agent.chat('a'.repeat(8_000))).rejects.toMatchObject({ name: 'AbortError' });
    expect(checkpoint.mock.calls[0][4]?.aborted).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    agent.destroy();
  }
});

it('does not charge an earlier subagent run again on a reused main-thread session', async () => {
  const agent = createMainThreadAgent({ ...get().settings, agentToolProfile: 'default' }, 'billing', '/fixture', [],
    { systemPrompt: 'Delegate once.' }, { agentDefinitions: [{
      name: 'reader', description: 'Read notes', mode: 'subagent', model: 'fast', prompt: 'Summarize the notes.',
    }] });
  fetch.mockResolvedValueOnce(toolReply('task', { agent: 'reader', prompt: 'Summarize notes.' }));
  try {
    const first = await agent.chat('delegate', () => undefined);
    expect(first.subagentCacheStatsByTier?.fast?.calls).toBe(1);
    const next = await agent.chat('answer directly', () => undefined);
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).hostname.split('.')[0])).toEqual([
      'primary', 'fast', 'primary', 'primary',
    ]);
    expect(next.subagentCacheStatsByTier).toBeUndefined();
  } finally {
    agent.destroy();
  }
});
