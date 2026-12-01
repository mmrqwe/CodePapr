import { DESKTOP_CONTROL_TOOL_NAME } from '@codepapr/core';
import { expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../store/internals/defaults';
import { toWorkerAgentSettings } from '../store/internals/workerSettings';
import { startAgentRuntime } from './agentRuntimeLoop';
import type { AgentWorkerToMainMessage, MainToAgentWorkerMessage } from './agentWorkerProtocol';

function completion(delta: unknown, finishReason: 'tool_calls' | 'stop'): Response {
  const chunk = { id: 'fixture', choices: [{ index: 0, delta, finish_reason: finishReason }] };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function toolCall(name: string, args: Record<string, unknown>): Response {
  return completion({ tool_calls: [{ index: 0, id: `call-${name}`, type: 'function', function: {
    name, arguments: JSON.stringify(args),
  } }] }, 'tool_calls');
}

it('routes desktop screenshots to the primary model and blocks a subagent that lists the tool', async () => {
  const messages: AgentWorkerToMainMessage[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(toolCall('task', { agent: 'reader', prompt: 'Read the fixture' }))
    .mockResolvedValueOnce(toolCall(DESKTOP_CONTROL_TOOL_NAME, { action: 'observe' }))
    .mockResolvedValueOnce(completion({ content: 'The subagent finished' }, 'stop'))
    .mockResolvedValueOnce(toolCall(DESKTOP_CONTROL_TOOL_NAME, { action: 'observe' }))
    .mockResolvedValueOnce(completion({ content: 'Done' }, 'stop'));
  let deliver!: (message: MainToAgentWorkerMessage) => void;
  startAgentRuntime({
    fetch,
    subscribe: (handler) => { deliver = handler; },
    postMessage: (message) => {
      messages.push(message);
      if (message.type === 'tool-request') {
        deliver({ type: 'tool-response', payload: {
          requestId: message.requestId, toolRequestId: message.toolRequestId, success: true,
          result: {
            observationId: 'fixture-window-observation', width: 100, height: 80, title: 'Fixture', app: 'Editor',
            __images: [{ mediaType: 'image/png', data: 'AAAA' }],
          },
        } });
      }
    },
  });

  deliver({ type: 'chat', payload: {
    requestId: 'desktop-subagent',
    sessionId: 'main-session',
    workspacePath: '/fixture',
    messages: [],
    userInput: 'Read the fixture',
    providerName: 'openai',
    model: 'gpt-4o',
    systemPrompt: 'Use the task tool.',
    parameters: { temperature: 0, topP: 1, maxTokens: 1_000, thinkingEnabled: false, reasoningEffort: '' },
    settings: toWorkerAgentSettings({
      ...DEFAULT_SETTINGS,
      apiMode: 'custom', apiFormat: 'openai', apiKey: 'test-key', baseURL: 'https://test.invalid', model: 'gpt-4o',
      fastModelEnabled: false,
    }),
    runtime: { mode: 'agent', agentDefinitions: [{
      name: 'reader', description: 'Read from a fixture.', mode: 'subagent', prompt: 'Read the fixture.',
      tools: { [DESKTOP_CONTROL_TOOL_NAME]: true },
    }] },
    toolDefinitions: [{
      name: DESKTOP_CONTROL_TOOL_NAME, description: 'Operate a granted desktop window.',
      parameters: { type: 'object', properties: {} },
    }],
  } });

  await vi.waitFor(() => expect(messages.some((message) => message.type === 'result')).toBe(true));
  expect(messages.filter((message) => message.type === 'tool-request')).toEqual([
    expect.objectContaining({ toolName: DESKTOP_CONTROL_TOOL_NAME, arguments: { action: 'observe' } }),
  ]);
  const requestBody = (index: number) => String(fetch.mock.calls[index]?.[1]?.body);
  expect(fetch).toHaveBeenCalledTimes(5);
  expect(requestBody(0)).toContain(DESKTOP_CONTROL_TOOL_NAME);
  expect(requestBody(1)).not.toContain(DESKTOP_CONTROL_TOOL_NAME);
  expect(requestBody(2)).toContain(`No handler for tool: ${DESKTOP_CONTROL_TOOL_NAME}`);
  expect(requestBody(4)).toContain('fixture-window-observation');
  expect(requestBody(4)).toContain('data:image/png;base64,AAAA');
});
