import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../store/internals/defaults';
import { toWorkerAgentSettings } from '../store/internals/workerSettings';
import { startAgentRuntime } from './agentRuntimeLoop';
import type { AgentWorkerToMainMessage, AppAgentPayload, MainToAgentWorkerMessage } from './agentWorkerProtocol';

function stream(delta: unknown, finishReason: 'tool_calls' | 'stop'): Response {
  const chunk = {
    id: 'test-completion',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('agent runtime tool IPC', () => {
  afterEach(() => vi.useRealTimers());

  it('cancels the same tool when its timeout expires after permissions resume', async () => {
    vi.useFakeTimers();
    const messages: AgentWorkerToMainMessage[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(stream({
        tool_calls: [{
          index: 0,
          id: 'tool-read',
          type: 'function',
          function: { name: 'read', arguments: '{}' },
        }],
      }, 'tool_calls'))
      .mockResolvedValueOnce(stream({ content: 'Done' }, 'stop'));
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    startAgentRuntime({
      fetch,
      subscribe: (handler) => { deliver = handler; },
      postMessage: (message) => {
        messages.push(message);
        if (message.type === 'tool-request') {
          deliver({ type: 'permission-wait', waiting: true, requestId: 'perm-1' });
          deliver({ type: 'permission-wait', waiting: true, requestId: 'perm-2' });
        }
      },
    });

    const timeoutMs = 100;
    deliver({
      type: 'init',
      payload: {
        settings: toWorkerAgentSettings({
          ...DEFAULT_SETTINGS,
          apiMode: 'custom',
          apiFormat: 'openai',
          apiKey: 'test-key',
          baseURL: 'https://test.invalid',
          model: 'gpt-4o',
          toolIpcTimeoutMs: timeoutMs,
        }),
        workspacePath: '',
        runtime: {},
        toolDefinitions: [{
          name: 'read',
          description: 'Read a file',
          parameters: { type: 'object', properties: {} },
        }],
      },
    });
    deliver({
      type: 'run-app-agent',
      requestId: 'app-run',
      payload: { appId: 'test-app', agentName: 'reader', task: 'Read a file', local: 'read' },
    });

    await vi.waitFor(() => expect(messages.some((message) => message.type === 'tool-request')).toBe(true));
    const toolRequest = messages.find((message) => message.type === 'tool-request');
    const cancels = () => messages.filter((message) => message.type === 'cancel-tool-request');

    deliver({ type: 'permission-wait', waiting: false, requestId: 'perm-1' });
    await vi.advanceTimersByTimeAsync(timeoutMs);
    expect(cancels()).toEqual([]);

    deliver({ type: 'permission-wait', waiting: false, requestId: 'perm-2' });
    await vi.advanceTimersByTimeAsync(timeoutMs);
    expect(cancels()).toEqual([{
      type: 'cancel-tool-request',
      requestId: 'app-run',
      toolRequestId: toolRequest?.toolRequestId,
    }]);
    await vi.waitFor(() => expect(messages.some((message) => message.type === 'app-agent-result')).toBe(true));
  });
});

describe('App Agent project memory', () => {
  it('uses an opted-in run snapshot even when the same Worker has older warmup memory', async () => {
    vi.resetModules();
    const { startAgentRuntime: startAppRuntime } = await import('./agentRuntimeLoop');
    const messages: AgentWorkerToMainMessage[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementation(async () => stream({ content: 'Done' }, 'stop'));
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    startAppRuntime({ fetch, subscribe: (handler) => { deliver = handler; }, postMessage: (message) => messages.push(message) });
    const init = (agentToolProfile: 'default' | 'minimal') => deliver({
      type: 'init',
      payload: {
        settings: toWorkerAgentSettings({
          ...DEFAULT_SETTINGS, apiMode: 'custom', apiFormat: 'openai', apiKey: 'test-key',
          baseURL: 'https://test.invalid', model: 'gpt-4o', agentToolProfile,
        }),
        workspacePath: '/test-workspace',
        runtime: { memorySection: 'Previous workspace project fact.' },
        toolDefinitions: [],
      },
    });
    init('default');

    const run = async (requestId: string, projectMemorySection: string | null, projectMemory = true) => {
      const payload: AppAgentPayload = {
        appId: 'test-app', agentName: 'reader', task: 'Explain the current project',
        inheritContext: { projectMemory }, projectMemorySection,
      };
      deliver({ type: 'run-app-agent', requestId, payload });
      await vi.waitFor(() => expect(messages.some((message) =>
        message.type === 'app-agent-result' && message.requestId === requestId)).toBe(true));
      return JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body)).messages;
    };

    const first = await run('memory-first', 'Previous workspace project fact.');
    const second = await run('memory-second', 'Updated workspace project fact.');
    const cleared = await run('memory-cleared', null);
    const optedOut = await run('memory-opted-out', 'Updated workspace project fact.', false);
    init('minimal');
    const minimal = await run('memory-minimal', 'Updated workspace project fact.');
    expect(JSON.stringify(first)).toContain('Previous workspace project fact.');
    expect(JSON.stringify(second)).toContain('Updated workspace project fact.');
    expect(JSON.stringify(second)).not.toContain('Previous workspace project fact.');
    expect(JSON.stringify(cleared)).not.toContain('workspace project fact.');
    expect(JSON.stringify(optedOut)).not.toContain('workspace project fact.');
    expect(JSON.stringify(minimal)).not.toContain('workspace project fact.');
    expect(first[0]).toEqual(second[0]);
    expect(second[0]).toEqual(cleared[0]);
    expect(fetch).toHaveBeenCalledTimes(5);
  });
});
