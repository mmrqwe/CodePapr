import { describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => ({})),
}));

import { createHarnessMediator, type HarnessMediator } from './headlessHarness';
import type {
  AgentWorkerToMainMessage,
  MainToAgentWorkerMessage,
} from './agentWorkerProtocol';
import { SESSION_BOOTSTRAP_MESSAGE_ID } from '../utils/contextSurface';
import { renderContextCheckpointContent } from '../utils/contextCompaction';
import { coreMessagesToContextMessages } from './compactionHandler';
import { createDefaultMcpSettings } from '../utils/mcpTypes';
import * as memoryCurator from '../utils/memoryCuratorRunner';
import { DEFAULT_SETTINGS } from '../store/internals/defaults';
import { resolveHeadlessCuratorSettings } from './headlessMemoryMaintenance';

interface Harness {
  mediator: HarnessMediator;
  toLoop: MainToAgentWorkerMessage[];
  emitted: AgentWorkerToMainMessage[];
  init(payload: Record<string, unknown>): void;
  run(payload: Record<string, unknown>): void;
}

function createHarness(): Harness {
  const toLoop: MainToAgentWorkerMessage[] = [];
  const emitted: AgentWorkerToMainMessage[] = [];
  const mediator = createHarnessMediator({
    deliverToLoop: (message) => { toLoop.push(message); },
    emit: (message) => { emitted.push(message); },
  });
  return {
    mediator,
    toLoop,
    emitted,
    init(payload) {
      mediator.handleInbound(
        { type: 'harness/init', payload } as unknown as MainToAgentWorkerMessage
      );
    },
    run(payload) {
      mediator.handleInbound(
        { type: 'harness/run', payload } as unknown as MainToAgentWorkerMessage
      );
    },
  };
}

function toolRequest(
  overrides: Partial<Extract<AgentWorkerToMainMessage, { type: 'tool-request' }>>
): Extract<AgentWorkerToMainMessage, { type: 'tool-request' }> {
  return {
    type: 'tool-request',
    requestId: 'r1',
    toolRequestId: 'r1:1',
    toolName: 'unknown',
    arguments: {},
    ...overrides,
  };
}

function lastToolResponse(harness: Harness) {
  const response = [...harness.toLoop].reverse().find((m) => m.type === 'tool-response');
  if (!response || response.type !== 'tool-response') {
    throw new Error('no tool-response delivered');
  }
  return response.payload;
}

const BASE_INIT = {
  requestId: 'h1',
  workspacePath: '/tmp/ws',
  settingsOverride: { provider: 'openai', model: 'gpt-test', apiKey: 'k', baseURL: 'https://x', apiMode: 'custom', apiFormat: 'openai' },
};

function checkpointRow(id: string, retainedTailStartMessageId: string) {
  return {
    id, role: 'assistant' as const, content: 'Older conversation summary', timestamp: 10,
    synthetic: true, hidden: true,
    contextCheckpoint: {
      version: 4, summary: 'Older conversation summary', renderedContent: 'Checkpoint rendered as a user message',
      sourceMessageCount: 2, sourceChars: 48, generatedAt: 10, modelName: 'fixture',
      modelTier: 'local' as const, retainedTailStartMessageId,
    },
  };
}

describe('harness mediator handshake', () => {
  it('pings back with the protocol version', () => {
    const harness = createHarness();
    expect(harness.mediator.handleInbound({ type: 'harness/ping' })).toBe(true);
    expect(harness.emitted[0]).toMatchObject({ type: 'harness-pong', protocolVersion: 1 });
  });

  it('passes non-harness frames through untouched before init', () => {
    const harness = createHarness();
    expect(harness.mediator.handleInbound({ type: 'ping' })).toBe(false);
    const forwarded = harness.mediator.handleOutgoing({ type: 'pong' });
    expect(forwarded).toEqual([{ type: 'pong' }]);
  });

  it('init delivers a desktop-shaped init frame and reports toolNames per mode', () => {
    const ask = createHarness();
    ask.init({ ...BASE_INIT, mode: 'ask' });
    const initFrame = ask.toLoop.find((m) => m.type === 'init');
    expect(initFrame).toBeDefined();
    if (initFrame?.type !== 'init') throw new Error();
    expect(initFrame.payload.toolDefinitions.map((t) => t.name)).not.toContain('write');
    expect(initFrame.payload.toolDefinitions.map((t) => t.name)).not.toContain('bash');
    expect(initFrame.payload.toolDefinitions.map((t) => t.name)).toContain('read');
    const ready = ask.emitted.find((m) => m.type === 'harness-ready');
    expect(ready).toMatchObject({ mode: 'ask', requestId: 'h1' });

    const agent = createHarness();
    agent.init({ ...BASE_INIT, mode: 'agent' });
    const agentInit = agent.toLoop.find((m) => m.type === 'init');
    if (agentInit?.type !== 'init') throw new Error();
    expect(agentInit.payload.toolDefinitions.map((t) => t.name)).toContain('write');
  });

  it('rejects unknown modes with an error frame', () => {
    const harness = createHarness();
    harness.init({ ...BASE_INIT, mode: 'app' });
    expect(harness.emitted.some((m) => m.type === 'error' && /mode/.test(String((m as { error?: string }).error)))).toBe(true);
  });

  it.each(['ask', 'plan', 'agent'] as const)('retains native web tools in %s when desktop MCP search is enabled', (mode) => {
    const defaults = createDefaultMcpSettings();
    const mcp = {
      ...defaults,
      enabled: true,
      servers: defaults.servers.map((server) => ({ ...server, enabled: server.category === 'search' })),
    };
    const harness = createHarness();
    harness.init({ ...BASE_INIT, mode, settingsOverride: { ...BASE_INIT.settingsOverride, mcp } });
    harness.run({ requestId: 'r1', sessionId: 's1', prompt: 'Search the web' });

    const chat = harness.toLoop.find((message) => message.type === 'chat');
    if (chat?.type !== 'chat') throw new Error('no chat frame');
    const toolNames = chat.payload.toolDefinitions.map((tool) => tool.name);
    expect(toolNames).toEqual(expect.arrayContaining(['websearch', 'webfetch']));
    expect(toolNames.some((name) => name.startsWith('mcp__'))).toBe(false);
    expect(chat.payload.systemPrompt).toContain('websearch');
    expect(chat.payload.systemPrompt).not.toMatch(/\[browser\]|app_publish|app_list|\[task\]|记忆候选|Memory candidate/);
    const request = toolRequest({ toolName: 'websearch', arguments: { query: 'example' } });
    expect(harness.mediator.handleOutgoing(request)).toEqual([request]);
  });
});

describe('harness tool profile (default | minimal)', () => {
  const initToolNames = (harness: Harness): string[] => {
    const initFrame = harness.toLoop.find((m) => m.type === 'init');
    if (initFrame?.type !== 'init') throw new Error('no init frame');
    return initFrame.payload.toolDefinitions.map((t) => t.name);
  };

  it('minimal + agent：恰好 7 项 allowlist，无 git/todo/lsp/app', () => {
    const harness = createHarness();
    harness.init({
      ...BASE_INIT,
      mode: 'agent',
      settingsOverride: { ...BASE_INIT.settingsOverride, agentToolProfile: 'minimal' },
    });
    expect([...initToolNames(harness)].sort()).toEqual(
      ['bash', 'edit', 'grep', 'read', 'webfetch', 'websearch', 'write']
    );
    const ready = harness.emitted.find((m) => m.type === 'harness-ready');
    if (ready?.type !== 'harness-ready') throw new Error('no harness-ready');
    expect([...ready.toolNames].sort()).toEqual(
      ['bash', 'edit', 'grep', 'read', 'webfetch', 'websearch', 'write']
    );
  });

  it('minimal + ask：mode 先砍写/bash，schema 只剩读与网页（无 write/edit/bash）', () => {
    const harness = createHarness();
    harness.init({
      ...BASE_INIT,
      mode: 'ask',
      settingsOverride: { ...BASE_INIT.settingsOverride, agentToolProfile: 'minimal' },
    });
    const names = initToolNames(harness);
    expect([...names].sort()).toEqual(['grep', 'read', 'webfetch', 'websearch']);
  });

  it('未指定 profile：与今天一致（全量，含 git/todo/lsp）', () => {
    const harness = createHarness();
    harness.init({ ...BASE_INIT, mode: 'agent' });
    const names = initToolNames(harness);
    expect(names).toContain('git');
    expect(names).toContain('todo');
    expect(names).toContain('lsp');
  });

  it('minimal 的 chat bootstrap 含极简工具面说明，且默认档不含该说明', () => {
    const minimal = createHarness();
    minimal.init({
      ...BASE_INIT,
      mode: 'agent',
      settingsOverride: { ...BASE_INIT.settingsOverride, agentToolProfile: 'minimal' },
    });
    minimal.run({ requestId: 'r1', sessionId: 's1', prompt: 'hi' });
    const chat = minimal.toLoop.find((m) => m.type === 'chat');
    if (chat?.type !== 'chat') throw new Error('no chat frame');
    const bootstrap = chat.payload.messages.find((m) => m.id === SESSION_BOOTSTRAP_MESSAGE_ID);
    expect(bootstrap?.content).toMatch(/极简|極簡|Minimal/);
    expect(bootstrap?.content).toContain('read / edit / write / grep / bash / websearch / webfetch');

    const dflt = createHarness();
    dflt.init({ ...BASE_INIT, mode: 'agent' });
    dflt.run({ requestId: 'r1', sessionId: 's1', prompt: 'hi' });
    const dfltChat = dflt.toLoop.find((m) => m.type === 'chat');
    if (dfltChat?.type !== 'chat') throw new Error('no chat frame');
    const dfltBootstrap = dfltChat.payload.messages.find((m) => m.id === SESSION_BOOTSTRAP_MESSAGE_ID);
    expect(dfltBootstrap?.content).not.toMatch(/极简工具面|極簡工具面|Minimal tool surface/);
  });
});

describe('harness run frame assembly', () => {
  it('only inherits a CLI credential on the same fast profile endpoint', () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      apiMode: 'custom' as const,
      apiFormat: 'openai' as const,
      apiKey: 'primary-fixture',
      baseURL: 'http://127.0.0.1:9080/v1',
      compactionModel: 'fast' as const,
      fastModelEnabled: true,
      fastModel: 'fast-model',
      fastApiKey: '',
      fastApiMode: 'deepseek' as const,
      fastApiFormat: 'openai' as const,
    };
    expect(resolveHeadlessCuratorSettings(settings).compactionModel).toBe('primary');
    const sameVendor = { ...settings, fastApiMode: settings.apiMode, fastApiFormat: settings.apiFormat };
    expect(resolveHeadlessCuratorSettings({ ...sameVendor, fastBaseURL: '' }).compactionModel).toBe('fast');
    expect(resolveHeadlessCuratorSettings({
      ...sameVendor, fastBaseURL: `${settings.baseURL}/`,
    }).compactionModel).toBe('fast');
    expect(resolveHeadlessCuratorSettings({
      ...sameVendor, fastBaseURL: 'https://fast.example/v1',
    }).compactionModel).toBe('primary');
    expect(resolveHeadlessCuratorSettings({
      ...settings, fastApiKey: 'distinct-fixture',
    }).compactionModel).toBe('fast');
  });

  it.each(['saved', 'expired'] as const)('confirms a headless compaction after its guarded memory write is %s', async (status) => {
    const oldMemory = '# Memory\n- Existing fact\n';
    const newMemory = '# Memory\n- Existing fact\n- New fact';
    const curate = vi.spyOn(memoryCurator, 'runMemoryCurator').mockImplementation(async (params) => {
      expect(params.material).toContain('Older verified decision');
      expect(params.material).not.toMatch(/ROLEPLAY_MARKER|LEGACY_MARKER|RETAINED_MARKER/);
      const result = await params.writeMemory!(params.workspacePath, newMemory, {
        expectedContent: params.currentMd,
        origin: 'memory-curator',
        writeDeadlineMs: params.writeDeadlineMs,
      });
      expect(result.ok).toBe(true);
      return { kind: 'updated', content: newMemory, written: true };
    });
    try {
      const harness = createHarness();
      harness.init({ ...BASE_INIT, mode: 'agent', memoryMaintenance: true, memorySection: oldMemory });
      harness.run({
        requestId: 'r1', sessionId: 's1', prompt: 'current turn',
        history: [
          { id: 'u1', role: 'user', content: 'Question', timestamp: 2, projectMemoryScope: 'project' },
          { id: 'tool-img', role: 'user', content: '[Image from tool read]', timestamp: 3, metadata: { toolImage: true } },
          { id: 'a1', role: 'assistant', content: 'Older verified decision', timestamp: 3 },
          { id: 'u2', role: 'user', content: 'Remember ROLEPLAY_MARKER', timestamp: 4, projectMemoryScope: 'roleplay' },
          { id: 'a2', role: 'assistant', content: 'ROLEPLAY_MARKER response', timestamp: 5 },
          { id: 'u3', role: 'user', content: 'LEGACY_MARKER', timestamp: 6 },
          { id: 'a3', role: 'assistant', content: 'LEGACY_MARKER response', timestamp: 7 },
          { id: 'u4', role: 'user', content: 'RETAINED_MARKER', timestamp: 8, projectMemoryScope: 'project' },
        ],
      });
      const chat = harness.toLoop.find((frame) => frame.type === 'chat');
      if (chat?.type !== 'chat') throw new Error('missing chat');
      expect(chat.payload.messages.map((entry) => entry.content)).toContain('Remember ROLEPLAY_MARKER');
      const beforeMaintenance = Date.now();
      const forwarded = harness.mediator.handleOutgoing({
        type: 'commit-context-compaction',
        chatRequestId: 'r1',
        request: {
          requestId: 'compact-1',
          intent: { sessionId: 's1' },
          commit: {
            sourceMessageIds: ['u1', 'a1', 'u2', 'a2', 'u3', 'a3'],
            retainedMessageIds: ['u4'],
            checkpointMessage: {
              contextCheckpoint: {
                skeleton: [{ userId: 'u1', q: 'Question', a: 'Older verified decision' }],
                summaryBlock: 'ROLEPLAY_MARKER summary',
                activityText: 'ROLEPLAY_MARKER activity',
              },
            },
          },
        },
      } as Extract<AgentWorkerToMainMessage, { type: 'commit-context-compaction' }>);
      expect(forwarded).toEqual([]);
      expect(harness.toLoop.some((frame) => frame.type === 'commit-context-compaction-response')).toBe(false);
      const read = harness.emitted.at(-1);
      if (read?.type !== 'harness-memory-request') throw new Error('missing memory read');
      expect(read.operation).toEqual({ kind: 'read' });
      harness.mediator.handleInbound({
        type: 'harness/memory-response',
        requestId: 'r1',
        operationId: read.operationId,
        reply: { ok: true, content: oldMemory },
      });
      const write = await vi.waitFor(() => {
        const last = harness.emitted.at(-1);
        if (last?.type !== 'harness-memory-request' || last.operation.kind !== 'write') {
          throw new Error('missing conditional memory write');
        }
        return last;
      });
      expect(write.operation).toEqual({
        kind: 'write', content: `${newMemory}\n`, expectedContent: oldMemory,
        deadlineUnixMs: expect.any(Number),
      });
      if (write.operation.kind !== 'write') throw new Error('missing memory write');
      expect(write.operation.deadlineUnixMs).toBeGreaterThanOrEqual(beforeMaintenance + 20_000);
      expect(write.operation.deadlineUnixMs).toBeLessThanOrEqual(Date.now() + 20_000);
      harness.mediator.handleInbound({
        type: 'harness/memory-response',
        requestId: 'r1',
        operationId: write.operationId,
        reply: status === 'saved' ? { ok: true } : { ok: false, reason: 'expired' },
      });
      await vi.waitFor(() => expect(harness.toLoop.at(-1)).toMatchObject({
        type: 'commit-context-compaction-response', requestId: 'compact-1', success: true,
      }));
      harness.mediator.handleOutgoing({
        type: 'refresh-bootstrap-request', requestId: 'r1', bootstrapRequestId: 'bootstrap-1',
      });
      expect(harness.toLoop.at(-1)).toMatchObject({
        type: 'refresh-bootstrap-response',
        bootstrap: status === 'saved' ? expect.stringContaining('New fact') : expect.not.stringContaining('New fact'),
      });
    } finally {
      curate.mockRestore();
    }
  });

  it('keeps known memory only in the same session after an unavailable read', () => {
    const harness = createHarness();
    const init = { ...BASE_INIT, mode: 'agent' };
    const run = (requestId: string, sessionId = 's1') => {
      harness.run({ requestId, sessionId, prompt: 'follow-up' });
      const chat = harness.toLoop.at(-1);
      if (chat?.type !== 'chat') throw new Error('no chat frame');
      harness.mediator.handleOutgoing({
        type: 'result', requestId, response: { role: 'assistant', content: 'ok' },
        deltaMessages: [{ id: requestId, role: 'user', content: 'previous turn', timestamp: 2 }],
        logLength: 2,
      } as Extract<AgentWorkerToMainMessage, { type: 'result' }>);
      return chat.payload;
    };

    harness.init({ ...init, memorySection: 'workspace memory marker' });
    expect(run('r1').messages[0]?.content).toContain('workspace memory marker');
    harness.init(init);
    expect(run('r2').messages[0]?.content).toContain('workspace memory marker');
    expect(run('r3', 's2').messages[0]?.content).not.toContain('workspace memory marker');

    harness.init({ ...init, memorySection: null });
    expect(run('r4').messages[0]?.content).not.toContain('workspace memory marker');
    harness.init(init);
    expect(run('r5').messages[0]?.content).not.toContain('workspace memory marker');

    harness.init({ ...init, memorySection: 'workspace memory marker' });
    expect(run('r6').messages[0]?.content).toContain('workspace memory marker');
    harness.init({ ...init, workspacePath: '/tmp/another' });
    const other = run('r7');
    expect(other.messages.map((message) => message.id)).toEqual([SESSION_BOOTSTRAP_MESSAGE_ID]);
    expect(other.messages[0]?.content).not.toContain('workspace memory marker');
  });

  it('run feeds the loop a chat frame with bootstrap + accumulated history', () => {
    const harness = createHarness();
    harness.init({ ...BASE_INIT, mode: 'agent' });
    harness.run({ requestId: 'r1', sessionId: 's1', userMessageId: 'u1', prompt: 'first' });
    const chat = harness.toLoop.find((m) => m.type === 'chat');
    if (chat?.type !== 'chat') throw new Error('no chat frame');
    expect(chat.payload.userInput).toBe('first');
    expect(chat.payload.messages[0]?.id).toBe(SESSION_BOOTSTRAP_MESSAGE_ID);
    expect(chat.payload.messages[0]?.metadata?.sessionBootstrap).toBe(true);
    expect(chat.payload.systemPrompt.length).toBeGreaterThan(0);
    expect(chat.payload.settings.model).toBe('gpt-test');

    // result 回写镜像后，第二个回合携带历史（含上一条 user 消息）
    const [published] = harness.mediator.handleOutgoing({
      type: 'result',
      requestId: 'r1',
      response: { role: 'assistant', content: 'ok' },
      deltaMessages: [
        { id: 'u1', role: 'user', content: 'first', timestamp: 2 },
        { id: 'a1', role: 'assistant', content: 'ok', timestamp: 3 },
      ],
      logLength: 3,
    } as Extract<AgentWorkerToMainMessage, { type: 'result' }>);
    expect(published).toMatchObject({ deltaMessages: [expect.objectContaining({ projectMemoryScope: 'project' }), {}] });
    harness.run({ requestId: 'r2', sessionId: 's1', prompt: 'second' });
    const chat2 = harness.toLoop.filter((m) => m.type === 'chat')[1];
    if (chat2?.type !== 'chat') throw new Error();
    expect(chat2.payload.messages.map((m) => m.id)).toEqual([SESSION_BOOTSTRAP_MESSAGE_ID, 'u1', 'a1']);
    expect(chat2.payload.userInput).toBe('second');
  });

  it('preserves the loaded roleplay marker when the Worker returns a reassembled retained turn', () => {
    const harness = createHarness();
    harness.init({ ...BASE_INIT, mode: 'agent' });
    const prior = { id: 'u0', role: 'user', content: 'Private roleplay fixture', timestamp: 2 } as const;
    harness.run({
      requestId: 'r1', sessionId: 'shared', userMessageId: 'u1', prompt: 'current CLI',
      history: [{ ...prior, projectMemoryScope: 'roleplay' }],
    });
    const [published] = harness.mediator.handleOutgoing({
      type: 'result', requestId: 'r1', response: { role: 'assistant', content: 'ok' },
      deltaMessages: [], logLength: 2, compacted: true,
      fullMessages: [prior, { id: 'u1', role: 'user', content: 'current CLI', timestamp: 3 }],
    } as Extract<AgentWorkerToMainMessage, { type: 'result' }>);
    expect(published).toMatchObject({
      fullMessages: [{ ...prior, projectMemoryScope: 'roleplay' }, { id: 'u1', projectMemoryScope: 'roleplay' }],
    });
  });

  it('continues named roleplay history without shared memory and saves its real user through compaction', async () => {
    const harness = createHarness();
    const init = { ...BASE_INIT, mode: 'agent', memoryMaintenance: true, memorySection: 'PROJECT_MEMORY_MARKER' };
    harness.init(init);
    const scope = 'roleplay';
    const nextPrompt = 'Remember CLI_ROLEPLAY_MARKER';
    harness.run({
      requestId: 'r1', sessionId: 'shared', userMessageId: 'cli-user', prompt: nextPrompt,
      history: [
        { id: 'old-project', role: 'user', content: 'Older project question', timestamp: 2, projectMemoryScope: 'project' },
        { id: 'prior', role: 'user', content: 'Private roleplay dialogue', timestamp: 3, projectMemoryScope: scope },
        { id: 'prior-answer', role: 'assistant', content: 'Private roleplay response', timestamp: 4 },
        { id: 'internal', role: 'user', content: 'Synthetic entry', timestamp: 5, synthetic: true },
      ],
    });
    const chat = harness.toLoop.find((frame) => frame.type === 'chat');
    if (chat?.type !== 'chat') throw new Error('missing chat');
    expect(chat.payload.messages.some((item) => item.content === 'Private roleplay dialogue')).toBe(true);
    expect(chat.payload.messages[0]?.content).not.toContain(init.memorySection);
    expect(chat.payload.runtime?.memorySection).toBeUndefined();

    harness.mediator.handleOutgoing({
      type: 'commit-context-compaction', chatRequestId: 'r1',
      request: {
        requestId: 'compact', intent: { sessionId: 'shared' },
        commit: {
          checkpointMessage: { id: 'checkpoint', role: 'assistant', content: '', timestamp: 6 },
          sourceMessageIds: ['old-project', 'prior', 'prior-answer', 'cli-user'],
        },
      },
    } as Extract<AgentWorkerToMainMessage, { type: 'commit-context-compaction' }>);
    expect(harness.toLoop.at(-1)).toMatchObject({ type: 'commit-context-compaction-response', success: true });
    harness.mediator.handleOutgoing({ type: 'refresh-bootstrap-request', requestId: 'r1', bootstrapRequestId: 'refresh' });
    expect(harness.toLoop.at(-1)).toMatchObject({ type: 'refresh-bootstrap-response', bootstrap: null });

    const [result] = harness.mediator.handleOutgoing({
      type: 'result', requestId: 'r1', response: { role: 'assistant', content: 'Memory candidate: CLI_ROLEPLAY_MARKER' },
      deltaMessages: [], compacted: true, logLength: 2,
      fullMessages: [
        { id: 'checkpoint', role: 'user', content: 'Compacted dialogue', timestamp: 6, metadata: { contextCheckpoint: true } },
        { id: 'cli-answer', role: 'assistant', content: 'CLI_ROLEPLAY_MARKER', timestamp: 7 },
      ],
    } as Extract<AgentWorkerToMainMessage, { type: 'result' }>);
    if (result?.type !== 'result' || !result.fullMessages) throw new Error('missing history');
    expect(result.fullMessages).toMatchObject([
      { id: 'cli-user', role: 'user', content: nextPrompt, projectMemoryScope: scope },
      { id: 'checkpoint', synthetic: true },
      { id: 'cli-answer' },
    ]);
    await vi.waitFor(() => expect(harness.emitted).toContainEqual({
      type: 'harness-memory-finished', requestId: 'r1', outcome: 'skipped',
    }));
    expect(harness.emitted.some((frame) => frame.type === 'harness-memory-request')).toBe(false);

    const reopened = createHarness();
    reopened.init(init);
    reopened.run({
      requestId: 'r2', sessionId: 'shared', prompt: 'Follow-up',
      history: result.fullMessages.map(({ metadata: _metadata, ...persisted }) => persisted),
    });
    const secondChat = reopened.toLoop.find((frame) => frame.type === 'chat');
    if (secondChat?.type !== 'chat') throw new Error('missing second chat');
    expect(secondChat.payload.messages[0]?.content).not.toContain(init.memorySection);
    expect(secondChat.payload.messages.some((item) => item.content === nextPrompt)).toBe(true);
    expect(secondChat.payload.messages.some((item) => item.content === 'CLI_ROLEPLAY_MARKER')).toBe(true);
  });

  it('run seeds the session mirror from host-restored history (fresh process)', () => {
    const harness = createHarness();
    harness.init({ ...BASE_INIT, mode: 'agent' });
    harness.run({
      requestId: 'r1',
      sessionId: 'restored-s1',
      prompt: 'follow-up',
      history: [
        { id: SESSION_BOOTSTRAP_MESSAGE_ID, role: 'assistant', content: 'stale bootstrap', timestamp: 1 },
        { id: 'u0', role: 'user', content: 'earlier', timestamp: 2 },
        { id: 'a0', role: 'assistant', content: 'answer', timestamp: 3 },
      ],
    });
    const chat = harness.toLoop.find((m) => m.type === 'chat');
    if (chat?.type !== 'chat') throw new Error('no chat frame');
    // stale bootstrap from the DB is dropped; the fresh one is prepended
    expect(chat.payload.messages.map((m) => m.id)).toEqual([SESSION_BOOTSTRAP_MESSAGE_ID, 'u0', 'a0']);
  });

  it('restores a legacy session without treating an uncommitted worker summary as active', () => {
    const harness = createHarness();
    harness.init({ ...BASE_INIT, mode: 'agent' });
    const worker = checkpointRow('pending', 'tail');
    harness.run({
      requestId: 'r1', sessionId: 'named', prompt: 'follow up', captureTranscript: true,
      history: [
        { id: 'u1', role: 'user', content: 'Preserve me', timestamp: 1 },
        { ...worker, contextCheckpoint: { ...worker.contextCheckpoint, compactionId: 'incomplete' } },
        { id: 'tail', role: 'user', content: 'Retained question', timestamp: 12 },
      ],
    });
    const chat = harness.toLoop.find(frame => frame.type === 'chat');
    if (chat?.type !== 'chat') throw new Error('missing chat');
    expect(chat.payload.messages.map(m => m.id)).toEqual([SESSION_BOOTSTRAP_MESSAGE_ID, 'u1', 'tail']);
  });

  it('projects a stored checkpoint and only the committed model row IDs', () => {
    const checkpoint = checkpointRow('checkpoint', 'tail-user');
    const raw = [
      { id: 'folded-user', role: 'user', content: 'Earlier request', timestamp: 2 },
      { id: 'folded-answer', role: 'assistant', content: 'Earlier answer', timestamp: 3 },
      checkpoint,
      { id: 'unmounted', role: 'assistant', content: 'Archive-only assistant message', timestamp: 11 },
      { id: 'tail-user', role: 'user', content: 'Retained question', timestamp: 12 },
    ];
    const run = (ids?: string[], requestContext?: 'off') => {
      const harness = createHarness();
      harness.init({ ...BASE_INIT, mode: 'agent' });
      harness.run({
        requestId: 'r1', sessionId: 'named', prompt: 'follow up', captureTranscript: true,
        history: raw, contextMessageIds: ids, requestContext,
      });
      const chat = harness.toLoop.find((frame) => frame.type === 'chat');
      if (chat?.type !== 'chat') throw new Error('missing chat');
      return chat.payload;
    };
    const projected = run(['checkpoint', 'tail-user']);
    expect(projected.captureTranscript).toBe(true);
    expect(projected.requestContext).toBeUndefined();
    expect(run(['checkpoint', 'tail-user'], 'off').requestContext).toBe('off');
    expect(projected.messages.map((message) => message.id)).toEqual([SESSION_BOOTSTRAP_MESSAGE_ID, 'checkpoint', 'tail-user']);
    expect(projected.messages[1]).toMatchObject({
      role: 'user', content: checkpoint.contextCheckpoint.renderedContent, metadata: { contextCheckpoint: true },
    });
    expect(run().messages.map((message) => message.id)).toEqual([SESSION_BOOTSTRAP_MESSAGE_ID, 'checkpoint', 'tail-user']);
    expect(raw[2]).toBe(checkpoint);
  });

  it.each([undefined, 0])('restores a desktop fold and CLI tool pair with task offset %s', taskLineStart => {
    const cp = checkpointRow('checkpoint', 'a1');
    const summary = '[Current task] Q: keep notes\n- [Step 1] list';
    const renderedContent = renderContextCheckpointContent(summary, 'en');
    const checkpoint = { ...cp, contextCheckpoint: {
      ...cp.contextCheckpoint, summary, renderedContent, taskLineStart,
    } };
    const harness = createHarness();
    harness.init({ ...BASE_INIT, mode: 'agent' });
    harness.run({
      sessionId: 'named', requestId: 'restart', prompt: 'next', captureTranscript: true,
      contextMessageIds: ['checkpoint', 'a1', 'read-result'],
      history: [
        { id: 'folded', role: 'user', content: 'keep notes', timestamp: 1 },
        checkpoint,
        { id: 'a1', role: 'assistant', content: '', timestamp: 11,
          toolCalls: [{ id: 'read', name: 'read', arguments: { path: 'test.md' } }] },
        { id: 'read-result', role: 'tool', content: 'original text', timestamp: 12,
          toolResult: { toolCallId: 'read', result: 'original text', success: true } },
      ],
    });
    const chat = harness.toLoop.find(frame => frame.type === 'chat');
    if (chat?.type !== 'chat') throw new Error('missing chat');
    const log = chat.payload.messages.slice(1);
    expect(log.map(row => row.role)).toEqual(['user', 'assistant', 'tool']);
    expect(log[0].content).toBe(renderedContent);
    expect(log[0].metadata?.taskLineStart).toBe(taskLineStart);
    const desktop = coreMessagesToContextMessages(log);
    expect(desktop[0].contextCheckpoint?.summary).toBe(summary);
    expect(desktop[0].contextCheckpoint?.taskLineStart).toBe(taskLineStart);
    expect(desktop[1].toolInvocations?.[0].contextContent).toBe('original text');
  });

  it.each([false, true])('keeps desktop execution evidence when restoring a named session (surface %s)', withSurface => {
    const harness = createHarness();
    harness.init({ ...BASE_INIT, mode: 'agent' });
    const evidence = {
      id: 'evidence', role: 'assistant', content: 'npm test passed', timestamp: 2,
      synthetic: true, hidden: true, carryForwardInContext: true,
    };
    const history = [
      { id: 'user', role: 'user', content: 'Run tests', timestamp: 1 },
      evidence,
      { ...evidence, id: 'notice', carryForwardInContext: false },
      { ...evidence, id: 'internal', role: 'user', hidden: false },
      { id: 'private', role: 'user', content: 'hidden', timestamp: 4, hidden: true },
    ];
    harness.run({
      requestId: 'r1', sessionId: 'named', prompt: 'follow up', captureTranscript: true, history,
      contextMessageIds: withSurface ? ['user', 'evidence'] : undefined,
    });
    const chat = harness.toLoop.find(frame => frame.type === 'chat');
    if (chat?.type !== 'chat') throw new Error('missing chat');
    expect(chat.payload.messages.map(m => m.id)).toEqual([SESSION_BOOTSTRAP_MESSAGE_ID, 'user', 'evidence']);
    expect(chat.payload.messages[2]).toMatchObject({
      role: 'assistant', content: 'npm test passed', metadata: { uiInjected: true },
    });
  });

  it('archives raw roleplay and tool appends even if the active epoch folds them away', () => {
    const harness = createHarness();
    const init = { ...BASE_INIT, mode: 'agent', memorySection: 'PROJECT_MEMORY' };
    harness.init(init);
    const prior = { id: 'older', role: 'user' as const, content: 'Private roleplay', timestamp: 2, projectMemoryScope: 'roleplay' };
    harness.run({
      requestId: 'r1', sessionId: 'named', prompt: 'new question', userMessageId: 'cli-user',
      captureTranscript: true, history: [prior],
    });
    const foldedAssistant = {
      id: 'early-assistant', role: 'assistant' as const, content: '', timestamp: 4,
      toolCalls: [{ id: 'call-1', name: 'read', arguments: {} }],
    };
    const foldedTool = {
      id: 'early-raw-tool', role: 'tool' as const, content: 'Folded tool output', timestamp: 5,
      toolResult: { toolCallId: 'call-1', result: 'Folded tool output', success: true },
    };
    const retainedAssistant = { ...foldedAssistant, id: 'late-assistant', timestamp: 6 };
    const retainedTool = {
      ...foldedTool, id: 'late-raw-tool', timestamp: 7, content: 'Retained tool output',
      toolResult: { ...foldedTool.toolResult, result: 'Retained tool output' },
    };
    const checkpoint = checkpointRow('checkpoint', retainedAssistant.id);
    const toolImage = {
      id: 'late-image', role: 'user' as const, content: '[Image from tool read]', timestamp: 8,
      images: [{ mediaType: 'image/png', data: 'synthetic' }], metadata: { toolImage: true },
    };
    const answer = { id: 'cli-answer', role: 'assistant' as const, content: 'The answer', timestamp: 11 };
    const archiveMessages = [
      { id: 'cli-user', role: 'user' as const, content: 'new question', timestamp: 3 },
      foldedAssistant, foldedTool, retainedAssistant, retainedTool, toolImage, answer, checkpoint,
    ];
    const [result] = harness.mediator.handleOutgoing({
      type: 'result', requestId: 'r1', response: { role: 'assistant', content: answer.content },
      deltaMessages: [], compacted: true, logLength: 5, archiveMessages,
      fullMessages: [
        { id: 'checkpoint', role: 'user', content: checkpoint.contextCheckpoint.renderedContent, timestamp: 10 },
        retainedAssistant, { ...retainedTool, id: 'late-assistant-tool-call-1' }, toolImage, answer,
      ],
    } as Extract<AgentWorkerToMainMessage, { type: 'result' }>);
    if (result?.type !== 'result' || !result.archiveMessages) throw new Error('missing archive');
    expect(result.archiveMessages).toEqual([
      { ...archiveMessages[0], projectMemoryScope: 'roleplay' }, ...archiveMessages.slice(1),
    ]);
    expect(result.fullMessages?.find(m => m.id === toolImage.id)?.images?.[0].data).toBe('');
    expect(result.contextMessageIds).toEqual(['checkpoint', retainedAssistant.id, retainedTool.id, toolImage.id, answer.id]);

    const reopened = createHarness();
    reopened.init(init);
    reopened.run({
      requestId: 'r2', sessionId: 'named', prompt: 'follow up', captureTranscript: true,
      history: [prior, ...result.archiveMessages], contextMessageIds: result.contextMessageIds,
    });
    const chat = reopened.toLoop.find((frame) => frame.type === 'chat');
    if (chat?.type !== 'chat') throw new Error('missing reopened chat');
    expect(chat.payload.messages.map((message) => message.id)).toEqual([
      SESSION_BOOTSTRAP_MESSAGE_ID, 'checkpoint', retainedAssistant.id, retainedTool.id, toolImage.id, answer.id,
    ]);
    expect(chat.payload.messages[0]?.content).not.toContain('PROJECT_MEMORY');
    expect(chat.payload.messages[3]).toEqual(retainedTool);
    expect(chat.payload.messages[4]?.images?.[0].data).toBe('');
    expect(result.archiveMessages.find(m => m.id === toolImage.id)?.images?.[0].data).toBe('synthetic');
  });

  it.each(['answered', 'pending', 'legacy'])('preserves raw images in a named session (%s)', state => {
    const harness = createHarness();
    harness.init({ ...BASE_INIT, mode: 'agent' });
    harness.run({ requestId: 'r1', sessionId: 'named', prompt: 'Inspect', captureTranscript: true });
    const image = {
      id: 'img', role: 'user' as const, content: '[Image from tool read_image]', timestamp: 3,
      images: [{ mediaType: 'image/png', data: 'PIC_FIXTURE' }], metadata: { toolImage: true },
    };
    const answer = { id: 'answer', role: 'assistant' as const, content: 'Done', timestamp: 4 };
    const rows = state === 'pending' ? [image] : [image, answer];
    const [result] = harness.mediator.handleOutgoing({
      type: 'result', requestId: 'r1', response: { role: 'assistant', content: 'Done' },
      deltaMessages: rows, logLength: rows.length,
      ...(state !== 'legacy' ? { archiveMessages: rows } : {}),
    } as Extract<AgentWorkerToMainMessage, { type: 'result' }>);
    if (result?.type !== 'result') throw new Error('missing result');
    expect(result.deltaMessages[0]?.images?.[0].data).toBe(state === 'answered' ? '' : 'PIC_FIXTURE');
    expect(image.images[0].data).toBe('PIC_FIXTURE');
    if (state !== 'legacy') expect(result.archiveMessages).toEqual(rows);
    if (state === 'answered') expect(JSON.stringify(result).split('PIC_FIXTURE')).toHaveLength(2);
  });

  it.each([true, false])('distinguishes legacy tool images from matching user text (has image: %s)', (hasImage) => {
    const harness = createHarness();
    harness.init({ ...BASE_INIT, mode: 'agent', memorySection: 'PROJECT_MEMORY' });
    harness.run({
      requestId: 'resumed', sessionId: 'named', prompt: 'continue', captureTranscript: true,
      history: [
        { id: 'roleplay', role: 'user', content: 'Roleplay', timestamp: 2, projectMemoryScope: 'roleplay' },
        {
          id: 'image', role: 'user', content: '[Image from tool read]', timestamp: 3,
          ...(hasImage ? { images: [{ mediaType: 'image/png', data: 'synthetic' }] } : {}),
        },
      ],
    });
    const chat = harness.toLoop.find((frame) => frame.type === 'chat');
    if (chat?.type !== 'chat') throw new Error('missing chat');
    expect(chat.payload.messages[0]?.content.includes('PROJECT_MEMORY')).toBe(!hasImage);
  });

  it('in-process history wins over host-restored payload on the same mirror', () => {
    const harness = createHarness();
    harness.init({ ...BASE_INIT, mode: 'agent' });
    harness.run({ requestId: 'r1', sessionId: 's1', prompt: 'first' });
    harness.mediator.handleOutgoing({
      type: 'result',
      requestId: 'r1',
      response: { role: 'assistant', content: 'ok' },
      deltaMessages: [{ id: 'u1', role: 'user', content: 'first', timestamp: 2 }],
      logLength: 2,
    } as Extract<AgentWorkerToMainMessage, { type: 'result' }>);
    harness.run({
      requestId: 'r2',
      sessionId: 's1',
      prompt: 'second',
      history: [{ id: 'stale', role: 'user', content: 'should be ignored', timestamp: 0 }],
    });
    const chat2 = harness.toLoop.filter((m) => m.type === 'chat')[1];
    if (chat2?.type !== 'chat') throw new Error();
    expect(chat2.payload.messages.map((m) => m.id)).toEqual([SESSION_BOOTSTRAP_MESSAGE_ID, 'u1']);
  });
});

describe('UI-bound headless policies', () => {
  it('question skip: immediate tool error + question.skipped event (never hangs)', () => {
    const harness = createHarness();
    harness.init({ ...BASE_INIT, mode: 'plan' });
    harness.run({ requestId: 'r1', sessionId: 's1', prompt: 'p' });
    const outgoing = harness.mediator.handleOutgoing(
      toolRequest({ toolName: 'question', arguments: { question: 'which?', options: [{ label: 'A' }] } })
    );
    expect(outgoing).toEqual([]);
    expect(lastToolResponse(harness)).toMatchObject({
      success: false,
      toolRequestId: 'r1:1',
    });
    expect(harness.emitted.some((m) => m.type === 'harness-event' && m.name === 'question.skipped')).toBe(true);
  });

  it('question auto-default: answers with first option + question.answered', () => {
    const harness = createHarness();
    harness.init({
      ...BASE_INIT,
      mode: 'plan',
      policy: { question: { mode: 'auto-default', answers: { 'which?': 'custom-b' } } },
    });
    harness.run({ requestId: 'r1', sessionId: 's1', prompt: 'p' });
    harness.mediator.handleOutgoing(
      toolRequest({ toolName: 'question', arguments: { question: 'which?', options: [{ label: 'A' }, { label: 'B' }] } })
    );
    expect(lastToolResponse(harness)).toMatchObject({ success: true });
    const result = lastToolResponse(harness).result as Record<string, unknown>;
    expect(result.answer).toBe('custom-b');
    const harnessEvent = harness.emitted.find((m) => m.type === 'harness-event');
    expect(harnessEvent).toMatchObject({ name: 'question.answered' });
  });

  it('todo runs in memory and snapshots via todo.updated', () => {
    const harness = createHarness();
    harness.init({ ...BASE_INIT, mode: 'agent' });
    harness.run({ requestId: 'r1', sessionId: 's1', prompt: 'p' });
    harness.mediator.handleOutgoing(toolRequest({
      toolName: 'todo',
      arguments: { goal: 'g', tasks: [{ id: 't1', summary: 's', status: 'pending' }] },
    }));
    const response = lastToolResponse(harness);
    expect(response.success).toBe(true);
    const payload = (response.result ?? {}) as Record<string, unknown>;
    expect((payload.todoList as Record<string, unknown>).goal).toBe('g');
    expect(harness.emitted.some((m) => m.type === 'harness-event' && m.name === 'todo.updated')).toBe(true);
  });

  it('UI-bound hallucinations fail fast with tool.unsupported', () => {
    const harness = createHarness();
    harness.init({ ...BASE_INIT, mode: 'agent' });
    harness.run({ requestId: 'r1', sessionId: 's1', prompt: 'p' });
    const names = ['app_list', 'app_render', 'browser', 'graph', 'task', 'workspace_project_graph',
      'workspace_project_diagnostics', 'mcp__srv__tool'];
    for (const name of names) {
      const routed = harness.mediator.handleOutgoing(toolRequest({ toolName: name }));
      expect(routed).toEqual([]);
    }
    const events = harness.emitted.filter((m) => m.type === 'harness-event' && m.name === 'tool.unsupported');
    expect(events).toHaveLength(names.length);
    expect(String(lastToolResponse(harness).error)).toContain('uiBoundUnsupported');
  });

  it.each(['ask', 'plan', 'agent'] as const)('%s routes only LSP diagnostics to Rust', (mode) => {
    const harness = createHarness();
    harness.init({ ...BASE_INIT, mode });
    harness.run({ requestId: 'r1', sessionId: 's1', prompt: 'p' });
    const chat = harness.toLoop.find((item) => item.type === 'chat');
    if (chat?.type !== 'chat') throw new Error('no chat frame');
    const definition = chat.payload.toolDefinitions.find((tool) => tool.name === 'diagnostics');
    expect(Object.keys(definition!.parameters.properties)).toEqual(['relativePath']);
    for (const args of [{}, { relativePath: 'a.ts' }, { project: false, relativePath: 'a.ts' }]) {
      const request = toolRequest({ toolName: 'diagnostics', arguments: args });
      expect(harness.mediator.handleOutgoing(request)).toEqual([request]);
    }
    const project = toolRequest({ toolName: 'diagnostics', arguments: { project: true, relativePath: 'a.ts' } });
    expect(harness.mediator.handleOutgoing(project)).toEqual([]);
    expect(lastToolResponse(harness)).toMatchObject({
      toolRequestId: project.toolRequestId, success: false, error: expect.stringContaining('project:true'),
    });
    expect(harness.emitted.at(-1)).toMatchObject({
      name: 'tool.unsupported', requestId: 'r1', sessionId: 's1', payload: { toolName: 'diagnostics' },
    });
  });

  it('blocks memory file writes returned to the desktop without delaying ordinary files', () => {
    const harness = createHarness();
    harness.init({ ...BASE_INIT, mode: 'agent' });
    harness.run({ requestId: 'r1', sessionId: 's1', prompt: 'p' });
    for (const request of [
      toolRequest({ toolName: 'write', arguments: { relativePath: '.CodePapr/MEMORY.md' } }),
      toolRequest({ toolName: 'edit', arguments: { path: ' ././.codepapr\\Memory.md ' } }),
      toolRequest({ toolName: 'patch', arguments: { patches: [{ path: 'a.ts' }, { file_path: '.CodePapr/MEMORY.md' }] } }),
    ]) {
      expect(harness.mediator.handleOutgoing(request)).toEqual([]);
      expect(lastToolResponse(harness)).toMatchObject({ success: false, error: expect.stringContaining('MEMORY.md') });
      expect(harness.emitted.at(-1)).toMatchObject({ name: 'tool.blocked', payload: { toolName: request.toolName } });
    }
    const read = toolRequest({ toolName: 'read', arguments: { relativePath: '.CodePapr/MEMORY.md' } });
    const patch = toolRequest({ toolName: 'patch', arguments: { patches: [{ relativePath: 'docs/MEMORY.md' }] } });
    for (const request of [read, patch]) expect(harness.mediator.handleOutgoing(request)).toEqual([request]);
  });

  it('reports a hidden tool rejected before IPC without duplicating dispatched failures', () => {
    const harness = createHarness();
    harness.init({ ...BASE_INIT, mode: 'agent' });
    harness.run({ requestId: 'r1', sessionId: 's1', prompt: 'p' });
    const event = { type: 'tool-call-end', toolCallId: 't1', toolName: 'graph', success: false } as const;
    const stream = { type: 'stream', requestId: 'r1', event } as const;
    expect(harness.mediator.handleOutgoing(stream)).toEqual([stream]);
    expect(harness.emitted.at(-1)).toMatchObject({ name: 'tool.unsupported', payload: { toolName: 'graph' } });
    harness.mediator.handleOutgoing({ ...stream, event: { ...event, toolCallId: 't2', arguments: {} } });
    harness.mediator.handleOutgoing({ ...stream, event: { ...event, toolCallId: 't3', durationMs: 1 } });
    harness.mediator.handleOutgoing({ ...stream, event: { ...event, toolCallId: 't4', toolName: 'read' } });
    expect(harness.emitted.filter((m) => m.type === 'harness-event')).toHaveLength(1);
  });

  it('ask mode blocks mutating git actions at execution time (desktop FilteringToolRegistry semantics)', () => {
    const harness = createHarness();
    harness.init({ ...BASE_INIT, mode: 'ask' });
    harness.run({ requestId: 'r1', sessionId: 's1', prompt: 'p' });
    const blocked = harness.mediator.handleOutgoing(
      toolRequest({ toolName: 'git', toolRequestId: 'r1:2', arguments: { action: 'commit' } })
    );
    expect(blocked).toEqual([]);
    expect(harness.emitted.some((m) => m.type === 'harness-event' && m.name === 'tool.blocked')).toBe(true);

    const allowed = harness.mediator.handleOutgoing(
      toolRequest({ toolName: 'git', toolRequestId: 'r1:3', arguments: { action: 'status' } })
    );
    expect(allowed).toHaveLength(1);
  });

  it('rust-hosted tool requests pass through unmediated', () => {
    const harness = createHarness();
    harness.init({ ...BASE_INIT, mode: 'agent' });
    harness.run({ requestId: 'r1', sessionId: 's1', prompt: 'p' });
    const frame = toolRequest({ toolName: 'workspace_read_file' });
    expect(harness.mediator.handleOutgoing(frame)).toEqual([frame]);
  });

  it('stream/result/tool-host-activity frames flow out unchanged', () => {
    const harness = createHarness();
    harness.init({ ...BASE_INIT, mode: 'agent' });
    harness.run({ requestId: 'r1', sessionId: 's1', prompt: 'p' });
    const stream = { type: 'stream', requestId: 'r1', event: { type: 'content-delta', delta: 'x' } } as const;
    expect(harness.mediator.handleOutgoing(stream)).toEqual([stream]);
    const activity = { type: 'tool-host-activity', requestId: 'r1', toolRequestId: 't', phase: 'start' } as const;
    expect(harness.mediator.handleOutgoing(activity)).toEqual([activity]);
  });
});

describe('context pipeline local responders', () => {
  it('answers refresh-bootstrap-request in place', () => {
    const harness = createHarness();
    harness.init({ ...BASE_INIT, mode: 'agent' });
    harness.run({ requestId: 'r1', sessionId: 's1', prompt: 'p' });
    const routed = harness.mediator.handleOutgoing({
      type: 'refresh-bootstrap-request',
      requestId: 'r1',
      bootstrapRequestId: 'r1:bootstrap-1',
    });
    expect(routed).toEqual([]);
    const response = harness.toLoop.find((m) => m.type === 'refresh-bootstrap-response');
    expect(response).toMatchObject({ bootstrapRequestId: 'r1:bootstrap-1', success: true });
  });

  it('acknowledges commit-context-compaction in memory with increasing generations', () => {
    const harness = createHarness();
    harness.init({ ...BASE_INIT, mode: 'agent' });
    harness.run({ requestId: 'r1', sessionId: 's1', prompt: 'p' });
    const intent = {
      requestId: 'cmp1',
      intent: { sessionId: 's1' },
      commit: { checkpointMessageId: 'c1', checkpointMessage: { id: 'c1', role: 'assistant' as const, content: '', timestamp: 1 }, insertIndex: 0, sourceMessageIds: [], retainedMessageIds: [] },
    };
    harness.mediator.handleOutgoing({ type: 'commit-context-compaction', chatRequestId: 'r1', request: intent } as never);
    const ack = harness.toLoop.find((m) => m.type === 'commit-context-compaction-response');
    expect(ack).toMatchObject({ success: true, generation: 1 });
  });
});
