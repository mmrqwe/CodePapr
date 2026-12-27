import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentRuntimeHandle } from '../agent/WorkerBackedAgent';
import { waitForAllProjectStateSaves } from '../utils/projectStorage';
import { createMockAgent } from './__test-utils__/createMockAgent';
import { normalizeSettings, useAgentStore } from './agentStore';
import { createAgent } from './internals/agentFactory';
import { useToastStore } from './toastStore';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

vi.mock('./internals/agentFactory', async (original) => ({
  ...await original<typeof import('./internals/agentFactory')>(),
  createAgent: vi.fn(),
}));
vi.mock('./internals/memoryTurnPipeline', () => ({
  runPreCompactCurator: vi.fn(), scheduleDeliveryCuratorForTurn: vi.fn(),
}));
vi.mock('./internals/contextCheckpoint', () => ({ maybeGenerateContextCheckpoint: vi.fn().mockResolvedValue(null) }));

const get = useAgentStore.getState;
const set = useAgentStore.setState;
const rpc = vi.mocked(invoke);
const factory = vi.mocked(createAgent);
const response = {
  role: 'assistant' as const, content: 'Completed with all required files.',
  cacheStats: { cacheCreationTokens: 0, cacheReadTokens: 0, newInputTokens: 1, outputTokens: 1, calls: 1 },
};

beforeEach(() => {
  vi.clearAllMocks();
  rpc.mockImplementation(async (command) => command === 'save_message_batch' ? { revision: 'saved' } : null);
  factory.mockReturnValue(createMockAgent({ chat: async () => response }));
  const messages = [{ id: 'prefix', role: 'user' as const, content: 'prefix', timestamp: 1 }];
  set({
    ...useAgentStore.getInitialState(),
    settings: normalizeSettings({
      apiKey: 'sk-test', fastModelEnabled: false, lang: 'en', multimodalEnabled: true, goalMaxIterations: 2,
    }),
    workspacePath: '/old',
    sessions: [{ id: 's', name: 's', provider: 'deepseek', model: 'm', createdAt: 1, updatedAt: 1 }],
    activeSessionId: 's', messages, sessionMessages: { s: messages },
  });
});

afterEach(async () => {
  get().closeWorkspace();
  await waitForAllProjectStateSaves();
});

it.each(['ask', 'agent'] as const)('expands the file reference and respects %s command permissions', async mode => {
  const chat = vi.fn<AgentRuntimeHandle['chat']>(async () => response);
  const fallback = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (command, args) => {
    if (command === 'read_text_file') {
      const path = (args as { relativePath: string }).relativePath;
      if (path.endsWith('/branch.md')) return { content: 'Branch !`git branch --show-current`\nReference @$1' };
      if (path === 'docs/My File.md') return { content: 'File contents' };
    }
    if (command === 'run_workspace_command') return { status: 0, stdout: 'feature-branch', stderr: '' };
    return fallback(command, args);
  });
  factory.mockReturnValue(createMockAgent({ chat }));
  useToastStore.getState().clearToasts();
  expect(await get().sendMessage('/branch "docs/My File.md"', undefined, mode)).toBe(true);
  expect(chat).toHaveBeenCalledOnce();
  const sent = chat.mock.calls[0][0];
  expect(sent).toContain('File contents');
  const actions = rpc.mock.calls.filter(([command]) => command === 'run_workspace_command');
  if (mode === 'ask') {
    expect(actions).toHaveLength(0);
    expect(sent).toContain('Ask mode skipped');
    expect(useToastStore.getState().toasts.at(-1)?.message).toContain('Ask mode skipped');
  } else {
    expect(actions).toHaveLength(1);
    expect(sent).toContain('feature-branch');
  }
});

it.each(['parameter', 'output', 'declared'])('only delegates when explicitly configured in a template (%s)', async source => {
  const chat = vi.fn<AgentRuntimeHandle['chat']>(async () => response);
  factory.mockReturnValue(createMockAgent({ chat }));
  set({ _agentDefinitions: [{ name: 'Scout', description: 'Scout', mode: 'subagent', prompt: 'check' }] });
  const fallback = rpc.getMockImplementation()!;
  const template = source === 'declared' ? '---\nagent: Scout\n---\n$ARGUMENTS'
    : source === 'parameter' ? '$ARGUMENTS' : '!`git branch --show-current`';
  rpc.mockImplementation(async (command, args) => {
    if (command === 'read_text_file') return { content: template };
    if (command === 'run_workspace_command') return { status: 0, stdout: '@Scout hello', stderr: '' };
    return fallback(command, args);
  });
  expect(await get().sendMessage('/echo @Scout hello')).toBe(true);
  const prompt = chat.mock.calls[0][0];
  expect(prompt).toContain('@Scout hello');
  expect(prompt.includes('Immediately delegate')).toBe(source === 'declared');
});

it('does not use blank positional parameters as input for required or defaulted commands', async () => {
  const chat = vi.fn<AgentRuntimeHandle['chat']>(async () => response);
  factory.mockReturnValue(createMockAgent({ chat }));
  expect(await get().sendMessage('/fix ""')).toBe(false);
  expect(chat).not.toHaveBeenCalled();
  expect(await get().sendMessage('/review ""')).toBe(true);
  expect(chat.mock.calls[0][0]).toContain('最近的改动');
});

it('keeps the Plan confirmation step for built-in change requests', async () => {
  const chat = vi.fn<AgentRuntimeHandle['chat']>(async () => response);
  factory.mockReturnValue(createMockAgent({ chat }));
  expect(await get().sendMessage('/fix login', undefined, 'plan')).toBe(true);
  expect(chat.mock.calls[0][0]).toContain('explicit user authorization');
  expect(chat.mock.calls[0][0]).not.toContain('This session is read-only');
});

it('does not execute a template before the model configuration is usable', async () => {
  set({ settings: normalizeSettings({ apiKey: '' }) });
  rpc.mockImplementation(async command => command === 'read_text_file' ? { content: '!`git status`' } : null);
  expect(await get().sendMessage('/branch')).toBe(false);
  expect(rpc).not.toHaveBeenCalledWith('run_workspace_command', expect.anything());
  expect(factory).not.toHaveBeenCalled();
});
