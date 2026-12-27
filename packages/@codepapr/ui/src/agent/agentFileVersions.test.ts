import { Agent } from '@codepapr/core';
import { afterEach, expect, it, vi } from 'vitest';
import { createMainThreadAgent } from '../store/internals/agentFactory';
import { DEFAULT_SETTINGS } from '../store/internals/defaults';
import { toWorkerAgentSettings } from '../store/internals/workerSettings';
import type { AgentWorkerToMainMessage, AgentWorkerToolResponse } from './agentWorkerProtocol';
import { WorkerBackedAgent } from './WorkerBackedAgent';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
afterEach(() => vi.restoreAllMocks());

const settings = { ...DEFAULT_SETTINGS, model: 'fixture', baseURL: 'https://example.invalid', apiKey: 'fixture' };
const relativePath = 'draft.txt';
const response = { role: 'assistant', content: 'ok' } as const;

function fixture() {
  const disk = { text: 'initial', writes: [] as string[] };
  invoke.mockImplementation(async (command, args) => {
    if (command === 'read_text_file') return { path: relativePath, content: disk.text, bytes: disk.text.length };
    if (command === 'write_text_file') {
      disk.text = args.content;
      disk.writes.push(disk.text);
      return { path: relativePath, bytes: disk.text.length };
    }
    return {};
  });
  return disk;
}

it('isolates a chat and concurrent app reading the same file, and forgets both on the next chat', async () => {
  const disk = fixture();
  let emit!: (message: AgentWorkerToMainMessage) => void;
  let main = '';
  let sequence = 0;
  const replies = new Map<string, (payload: AgentWorkerToolResponse) => void>();
  const agent = new WorkerBackedAgent({
    sessionId: 'test', workspacePath: '/ws', initialMessages: [], settings: toWorkerAgentSettings(settings),
    providerName: settings.provider, model: settings.model, systemPrompt: 'fixture', runtime: {},
    parameters: { temperature: 0, maxTokens: 256, topP: 1, thinkingEnabled: false, reasoningEffort: 'medium' },
    transport: {
      kind: 'worker',
      addMessageListener(fn) { emit = fn; },
      addErrorListener() {},
      terminate() {},
      post(message) {
        if (message.type === 'chat') main = message.payload.requestId;
        if (message.type === 'tool-response') replies.get(message.payload.toolRequestId)?.(message.payload);
      },
    },
  });
  const tool = (requestId: string, content?: string) => new Promise<AgentWorkerToolResponse>(resolve => {
    const toolRequestId = String(++sequence);
    replies.set(toolRequestId, resolve);
    emit({ type: 'tool-request', requestId, toolRequestId, toolName: content == null ? 'read' : 'write',
      arguments: { relativePath, content } });
  });
  const finish = () => emit({ type: 'result', requestId: main, response, logLength: 0, deltaMessages: [] });

  try {
    const chat = agent.chat('main');
    const app = agent.runAppAgent({ appId: 'fixture', agentName: 'helper', task: 'rewrite' }, undefined, 'app');
    expect((await tool(main)).success).toBe(true);
    disk.text = 'first user edit';
    expect((await tool('app')).success).toBe(true);
    const stale = await tool(main, 'stale main');
    const current = await tool('app', 'fresh app');
    disk.text = 'second user edit';
    const newer = await tool('app', 'stale app');
    emit({ type: 'app-agent-result', requestId: 'app', content: 'ok' });
    finish();
    await Promise.all([chat, app]);
    const next = agent.chat('another request');
    const fresh = await tool(main, 'fresh main');
    finish();
    await next;
    expect(stale.error).toContain('FILE_WRITE_CONFLICT');
    expect(current.success).toBe(true);
    expect(newer.error).toContain('FILE_WRITE_CONFLICT');
    expect(fresh.success).toBe(true);
    expect(disk.writes).toEqual(['fresh app', 'fresh main']);
  } finally {
    agent.destroy();
  }
});

it('resets the main-thread fallback registry for each turn even after a conflict', async () => {
  const disk = fixture();
  vi.spyOn(Agent.prototype, 'chat').mockImplementation(async function(this: Agent, command) {
    const registry = this.getSession().toolRegistry;
    if (command === 'stale') {
      await registry.execute('read', { relativePath });
      disk.text = 'external';
    }
    await registry.execute('write', { relativePath, content: command });
    return { ...response };
  });
  const agent = createMainThreadAgent(settings, 'local', '/ws');
  try {
    await expect(agent.chat('stale')).rejects.toThrow('FILE_WRITE_CONFLICT');
    expect(disk.text).toBe('external');
    await agent.chat('retry');
    expect(disk.writes).toEqual(['retry']);
  } finally {
    agent.destroy();
  }
});
