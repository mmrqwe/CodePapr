import { expect, it, vi } from 'vitest';
import { startAgentRuntime } from './agentRuntimeLoop';
import { createHarnessMediator } from './headlessHarness';
import type { AgentWorkerToMainMessage, MainToAgentWorkerMessage } from './agentWorkerProtocol';

function completion(tools: Array<[string, Record<string, unknown>]>): Response {
  const delta = tools.length ? {
    tool_calls: tools.map(([name, args], index) => ({
      index, id: `call-${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) },
    })),
  } : { content: 'Done' };
  const chunk = { choices: [{ index: 0, delta, finish_reason: tools.length ? 'tool_calls' : 'stop' }] };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

it('finishes a headless turn with UI-only calls and sends only file diagnostics to the host', async () => {
  const messages: AgentWorkerToMainMessage[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(completion([
      ['diagnostics', { project: true }],
      ['diagnostics', { relativePath: 'a.ts' }],
      ['graph', {}],
      ['task', { agent: 'explore', prompt: 'Check a.ts' }],
      ['write', { relativePath: '.CodePapr/MEMORY.md', content: 'x' }],
    ]))
    .mockResolvedValueOnce(completion([]));
  let deliver!: (message: MainToAgentWorkerMessage) => void;
  const mediator = createHarnessMediator({
    deliverToLoop: (message) => deliver(message),
    emit: (message) => messages.push(message),
  });
  startAgentRuntime({
    fetch,
    subscribe: (handler) => { deliver = handler; },
    postMessage: (message) => {
      for (const frame of mediator.handleOutgoing(message)) {
        messages.push(frame);
        if (frame.type === 'tool-request' && frame.toolName === 'diagnostics' && frame.arguments.relativePath) {
          deliver({ type: 'tool-response', payload: {
            requestId: frame.requestId, toolRequestId: frame.toolRequestId, success: true, result: { totalCount: 2 },
          } });
        }
      }
    },
  });
  mediator.handleInbound({ type: 'harness/init', payload: {
    requestId: 'init', workspacePath: '/fixture', mode: 'agent',
    settingsOverride: {
      apiMode: 'custom', apiFormat: 'openai', provider: 'openai', model: 'gpt-4o',
      apiKey: 'test-key', baseURL: 'https://test.invalid',
    },
  } });
  mediator.handleInbound({ type: 'harness/run', payload: { requestId: 'r1', sessionId: 's1', prompt: 'Check a.ts' } });

  await vi.waitFor(() => expect(messages.some((frame) => frame.type === 'result')).toBe(true));
  expect(messages.filter((frame) => frame.type === 'tool-request')).toEqual([
    expect.objectContaining({ toolName: 'diagnostics', arguments: { relativePath: 'a.ts' } }),
  ]);
  const events = messages.filter((frame) => frame.type === 'harness-event');
  expect(events.map((event) => [event.name, event.payload.toolName]).sort()).toEqual([
    ['tool.blocked', 'write'], ['tool.unsupported', 'diagnostics'],
    ['tool.unsupported', 'graph'], ['tool.unsupported', 'task'],
  ]);
  expect(fetch).toHaveBeenCalledTimes(2);
  const requests = fetch.mock.calls.map((call) => String(call[1]?.body));
  expect(requests[0]).not.toMatch(/project:true|\[task\]|\[graph\]/);
  expect(requests[1]).toContain('uiBoundUnsupported');
  expect(requests[1]).toContain('totalCount');
});
