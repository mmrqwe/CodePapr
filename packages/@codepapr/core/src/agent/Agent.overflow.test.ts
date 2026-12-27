import { describe, expect, it, vi } from 'vitest';
import {
  Agent,
  buildContextSnapshot,
  type IRequestBuilder,
  type ICacheValidator,
  type ContextCompactionConfig,
} from './Agent';
import { ContextBudgetRejectedError } from '../context/ContextBudget';
import { createHeadlessCompaction } from './headlessCompaction';
import { Session } from './Session';
import { ImmutablePrefix } from '../cache/ImmutablePrefix';
import { AppendOnlyLog } from '../cache/AppendOnlyLog';
import { ToolRegistry } from '../tool/ToolRegistry';
import type {
  ICacheValidation,
  IChatRequest,
  IChatResponse,
  IChatStreamEvent,
  ILLMProvider,
  IToolCall,
  IToolDefinition,
} from '@codepapr/types';

function overflowError(): Error {
  return Object.assign(
    new Error('OpenAI-compatible API error (context_length_exceeded): maximum context length exceeded'),
    { retriable: false, status: 400 }
  );
}

interface BuildOptions {
  provider: ILLMProvider;
  maxTokens?: number;
  systemPrompt?: string;
  compactionHandler: (messages: unknown[], trigger?: unknown) => Promise<{ messages: unknown[] } | null>;
  contextCompaction?: Partial<ContextCompactionConfig>;
  tools?: Array<{ def: IToolDefinition; handler: (args: Record<string, unknown>) => unknown }>;
}

function makeToolDefinition(name: string): IToolDefinition {
  return {
    name,
    description: `${name} 测试工具`,
    parameters: { type: 'object', properties: {} },
  };
}

function buildAgent(options: BuildOptions) {
  const registry = new ToolRegistry();
  for (const tool of options.tools ?? []) {
    registry.register(tool.def, async (args) => tool.handler(args));
  }

  const prefix = new ImmutablePrefix({
    systemPrompt: options.systemPrompt ?? '测试系统提示词',
    tools: (options.tools ?? []).map((tool) => tool.def),
    model: 'test-model',
    parameters: { temperature: 0.7, topP: 1, maxTokens: options.maxTokens },
  });
  const log = new AppendOnlyLog('test-session');
  const session = new Session({ sessionId: 'test-session', prefix, toolRegistry: registry, log });

  const requestBuilder: IRequestBuilder = {
    build: (buildOpts) => {
      const request: IChatRequest = {
        messages: [...buildOpts.appendLog.getAllMessages(), ...(buildOpts.suffixMessages ?? [])],
        model: buildOpts.model,
        temperature: buildOpts.temperature,
        tools: buildOpts.tools,
      };
      return request;
    },
    resetLogTracking: vi.fn(),
  };
  const cacheValidator: ICacheValidator = {
    validate: (): ICacheValidation => ({
      prefixCached: false,
      prefixCreated: false,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      newInputTokens: 100,
      outputTokens: 10,
      cacheHitRate: 0,
    }),
  };

  const agent = new Agent({
    session,
    provider: options.provider,
    providerName: 'deepseek',
    requestBuilder,
    cacheValidator,
    maxToolRounds: 5,
    contextCompaction: {
      // v4：maxContextTokens 即触发线（窗口 × 90% 由调用方换算），无 soft 层。
      maxContextTokens: 1_000,
      handler: options.compactionHandler as never,
      ...options.contextCompaction,
    },
  });
  return { agent, log };
}

function okResponse(content: string): IChatResponse {
  return {
    id: 'resp',
    choices: [{ message: { role: 'assistant', content }, finishReason: 'stop' }],
  };
}

function responseWithToolCalls(toolCalls: IToolCall[]): IChatResponse {
  return {
    id: 'resp-1',
    choices: [
      {
        message: { role: 'assistant', content: '', toolCalls },
        finishReason: 'tool_calls',
      },
    ],
  };
}

function buildProvider(chat: ILLMProvider['chat']): ILLMProvider {
  return {
    name: 'test',
    models: ['test-model'],
    chat,
    validate: () => true,
  };
}

const COMPACTION_RESULT = {
  messages: [{ id: 'cp', role: 'user' as const, content: '[摘要]', timestamp: 1 }],
};

describe('Agent provider-overflow recovery (PR3)', () => {
  it('keeps tool names within the original assistant round when IDs repeat', () => {
    const snapshot = buildContextSnapshot({
      model: 'test',
      messages: ['read', 'list'].flatMap(name => [
        { id: name, role: 'assistant' as const, content: '', timestamp: 1, toolCalls: [{ id: 'tool-call-0', name, arguments: {} }] },
        { id: name + '-result', role: 'tool' as const, content: name, timestamp: 2, toolResult: { toolCallId: 'tool-call-0', success: true, result: name } },
      ]),
    }, 1);
    expect(snapshot.messages.filter(message => message.role === 'tool').map(message => message.toolName)).toEqual(['read', 'list']);
  });

  it('does not reuse the old usage measurement after an epoch replacement', async () => {
    const chat = vi.fn<ILLMProvider['chat']>()
      .mockResolvedValueOnce({ ...okResponse('done'), usage: { input_tokens: 2_000, output_tokens: 10 } })
      .mockResolvedValueOnce(okResponse('second'));
    const handler = vi.fn(async () => COMPACTION_RESULT);
    const { agent, log } = buildAgent({ provider: buildProvider(chat), compactionHandler: handler });
    await agent.chat('hi');
    log.replaceMessages(COMPACTION_RESULT.messages);
    await agent.chat('after restore');
    expect(handler).not.toHaveBeenCalled();
  });

  it('propagates cancellation from emergency compaction', async () => {
    const chat = vi.fn<ILLMProvider['chat']>().mockRejectedValueOnce(overflowError());
    const abort = new DOMException('Cancelled', 'AbortError');
    const { agent } = buildAgent({
      provider: buildProvider(chat), compactionHandler: () => Promise.reject(abort),
    });
    await expect(agent.chat('hi')).rejects.toBe(abort);
    expect(chat).toHaveBeenCalledOnce();
  });

  it('discards a compaction that resolves after the user cancels', async () => {
    const controller = new AbortController();
    const chat = vi.fn<ILLMProvider['chat']>();
    const { agent, log } = buildAgent({
      provider: buildProvider(chat), compactionHandler: async () => {
        controller.abort();
        return COMPACTION_RESULT;
      },
    });
    const userText = 'x'.repeat(8_000);
    await expect(agent.chat(userText, undefined, undefined, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(chat).not.toHaveBeenCalled();
    expect(log.getLastMessage()?.content).toEqual(userText);
  });

  it('runs emergency compaction once and retries the request', async () => {
    const chat = vi.fn<ILLMProvider['chat']>()
      .mockRejectedValueOnce(overflowError())
      .mockResolvedValueOnce(okResponse('恢复成功'));

    const handler = vi.fn(async () => ({
      ...COMPACTION_RESULT,
      cacheStats: { cacheCreationTokens: 0, cacheReadTokens: 0, newInputTokens: 10, outputTokens: 5, calls: 1, cacheHitRate: 0 },
    }));

    const { agent } = buildAgent({ provider: buildProvider(chat), compactionHandler: handler });
    const events: IChatStreamEvent[] = [];
    const response = await agent.chat('hi', (event) => events.push(event), undefined, undefined, 'turn-id');

    expect(chat).toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenCalledTimes(1);
    expect((handler.mock.calls[0] as unknown[])[1]).toBe('provider-overflow');
    expect((handler.mock.calls[0] as unknown[])[2]).toMatchObject({
      signal: expect.any(AbortSignal), userMessageId: 'turn-id',
    });
    expect(events.some((event) => event.type === 'context-compacted')).toBe(true);
    expect(response.content).toBe('恢复成功');
    expect(response.cacheStats).toMatchObject({ calls: 2, newInputTokens: 110, outputTokens: 15 });
  });

  it('retains the partial answer and its suffix when a continuation needs emergency compaction', async () => {
    const chat = vi.fn<ILLMProvider['chat']>()
      .mockResolvedValueOnce({
        id: 'chunk',
        choices: [{ message: { role: 'assistant', content: 'first ', reasoningContent: 'thought' }, finishReason: 'length' }],
      })
      .mockRejectedValueOnce(overflowError())
      .mockResolvedValueOnce(okResponse('last'));
    const handler = vi.fn(async () => COMPACTION_RESULT);
    const { agent, log } = buildAgent({ provider: buildProvider(chat), compactionHandler: handler });
    const events: IChatStreamEvent[] = [];
    const response = await agent.chat('hi', (event) => events.push(event));

    expect(response).toMatchObject({ content: 'first last', reasoningContent: 'thought', cacheStats: { calls: 2 } });
    expect(chat.mock.calls[2]?.[0].messages.slice(-2).map(m => m.content)).toEqual(
      chat.mock.calls[1]?.[0].messages.slice(-2).map(m => m.content),
    );
    expect(log.toMessageArray().map(m => m.content)).toEqual(['[摘要]', 'first last']);
    expect(events.filter(event => event.type === 'assistant-round-start')).toHaveLength(0);
    expect(handler).toHaveBeenCalledOnce();
  });

  it('retries at most once: second overflow throws ContextBudgetRejectedError', async () => {
    const chat = vi.fn<ILLMProvider['chat']>().mockRejectedValue(overflowError());

    const handler = vi.fn(async () => COMPACTION_RESULT);

    const { agent } = buildAgent({ provider: buildProvider(chat), compactionHandler: handler });
    await expect(agent.chat('hi')).rejects.toBeInstanceOf(ContextBudgetRejectedError);
    expect(chat).toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('throws ContextBudgetRejectedError when emergency compaction fails', async () => {
    const chat = vi.fn<ILLMProvider['chat']>().mockRejectedValue(overflowError());

    const handler = vi.fn(async () => null);
    const { agent } = buildAgent({
      provider: buildProvider(chat),
      compactionHandler: handler as BuildOptions['compactionHandler'],
    });
    await expect(agent.chat('hi')).rejects.toBeInstanceOf(ContextBudgetRejectedError);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('does not compact on non-overflow errors', async () => {
    const chat = vi.fn<ILLMProvider['chat']>().mockRejectedValue(new Error('network down'));

    const handler = vi.fn(async () => null);
    const { agent } = buildAgent({
      provider: buildProvider(chat),
      compactionHandler: handler as BuildOptions['compactionHandler'],
    });
    await expect(agent.chat('hi')).rejects.toThrow('network down');
    expect(handler).not.toHaveBeenCalled();
  });

  it('treats Anthropic "prompt is too long" 400 as overflow and runs emergency compaction', async () => {
    // Anthropic 上下文超限的真实文案与 OpenAI 系完全不同——旧正则全部不匹配，
    // Claude 路线超限会把裸错误直接抛给用户，不走 emergency-compact 恢复。
    const anthropicOverflow = Object.assign(
      new Error('Anthropic API error: prompt is too long: 210432 tokens > 200000 maximum'),
      { retriable: false, status: 400 },
    );
    const chat = vi.fn<ILLMProvider['chat']>()
      .mockRejectedValueOnce(anthropicOverflow)
      .mockResolvedValueOnce(okResponse('恢复成功'));

    const handler = vi.fn(async () => COMPACTION_RESULT);

    const { agent } = buildAgent({ provider: buildProvider(chat), compactionHandler: handler });
    const events: IChatStreamEvent[] = [];
    const response = await agent.chat('hi', (event) => events.push(event));

    expect(chat).toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenCalledTimes(1);
    expect((handler.mock.calls[0] as unknown[])[1]).toBe('provider-overflow');
    expect(events.some((event) => event.type === 'context-compacted')).toBe(true);
    expect(response.content).toBe('恢复成功');
  });
});

describe('Agent round-start context budget decision (PR2)', () => {
  function bigOutputToolResponse(id: string, name = 'read'): IChatResponse {
    return responseWithToolCalls([{ id, name, arguments: {} }]);
  }

  it.each([
    { maxTokens: 2_100, retained: ['two', 'three'] },
    { maxTokens: 2_200, retained: ['three'] },
  ])('counts the prefix, tools and $maxTokens output tokens before folding', async ({ maxTokens, retained }) => {
    const chat = vi.fn<ILLMProvider['chat']>()
      .mockResolvedValueOnce(bigOutputToolResponse('one'))
      .mockResolvedValueOnce(bigOutputToolResponse('two'))
      .mockResolvedValueOnce(bigOutputToolResponse('three'))
      .mockResolvedValueOnce(okResponse('done'));
    const def = { ...makeToolDefinition('read'), description: 'd'.repeat(500) };
    const config = createHeadlessCompaction({ windowTokens: 5_000, lang: 'en' });
    const { agent } = buildAgent({
      provider: buildProvider(chat), maxTokens, systemPrompt: 's'.repeat(3_400),
      contextCompaction: config, compactionHandler: vi.fn(),
      tools: [{ def, handler: () => 'x'.repeat(1_070) }],
    });
    await expect(agent.chat('Check arithmetic')).resolves.toMatchObject({ content: 'done' });
    const log = chat.mock.calls[3][0].messages;
    expect(log[0].content).toContain('Check arithmetic');
    expect(log.filter(m => m.toolResult).map(m => m.toolResult?.toolCallId)).toEqual(retained);
    expect(log.filter(m => m.toolCalls?.length).map(m => m.toolCalls![0].id)).toEqual(retained);
  });

  it('低于触发线：不压缩', async () => {
    const handler = vi.fn(async () => COMPACTION_RESULT);
    const chat = vi.fn<ILLMProvider['chat']>().mockResolvedValueOnce(okResponse('ok'));
    const { agent } = buildAgent({ provider: buildProvider(chat), compactionHandler: handler });

    const events: IChatStreamEvent[] = [];
    await agent.chat('hi', (event) => events.push(event));

    expect(handler).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === 'context-compacted')).toBe(false);
  });

  it('超过触发线：走压缩 handler（token-limit）', async () => {
    const handler = vi.fn(async () => COMPACTION_RESULT);
    const big = 'y'.repeat(20_000);
    const chat = vi.fn<ILLMProvider['chat']>()
      .mockResolvedValueOnce(bigOutputToolResponse('t0'))
      .mockResolvedValueOnce(okResponse('compacted'));
    const { agent } = buildAgent({
      provider: buildProvider(chat),
      compactionHandler: handler,
      tools: [{ def: makeToolDefinition('read'), handler: () => big }],
    });

    const response = await agent.chat('hi');

    expect(response.content).toBe('compacted');
    expect(handler).toHaveBeenCalledTimes(1);
    expect((handler.mock.calls[0] as unknown[])[1]).toBe('token-limit');
  });

  it('没有有效 usage 时仍按本地历史与工具结果估算压缩预算', async () => {
    const handler = vi.fn(async () => COMPACTION_RESULT);
    const chat = vi.fn<ILLMProvider['chat']>()
      .mockResolvedValueOnce({ ...bigOutputToolResponse('t0'), usage: { input_tokens: 0, output_tokens: 10 } })
      .mockResolvedValueOnce(okResponse('compacted'));
    const { agent } = buildAgent({
      provider: buildProvider(chat),
      compactionHandler: handler,
      tools: [{ def: makeToolDefinition('read'), handler: () => 'x'.repeat(3_200) }],
    });

    await expect(agent.chat('x'.repeat(1_200))).resolves.toMatchObject({ content: 'compacted' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('续写前实测超触发线时保留已合并的输出，照常续写', async () => {
    const handler = vi.fn(async () => COMPACTION_RESULT);
    const big = 'x'.repeat(500);
    // 两轮工具调用后第三轮 finishReason=length 触发续写，usage 实测 900 >
    // 触发线 800。续写保留内存里已合并的输出，真超限由 provider 回复触发恢复。
    const chat = vi.fn<ILLMProvider['chat']>()
      .mockResolvedValueOnce(bigOutputToolResponse('t0'))
      .mockResolvedValueOnce(bigOutputToolResponse('t1'))
      .mockResolvedValueOnce({
        id: 'r3',
        choices: [
          { message: { role: 'assistant' as const, content: 'partial' }, finishReason: 'length' },
        ],
        usage: { input_tokens: 900, output_tokens: 10 },
      })
      .mockResolvedValueOnce(okResponse('done'));
    const { agent } = buildAgent({
      provider: buildProvider(chat),
      compactionHandler: handler,
      tools: [{ def: makeToolDefinition('read'), handler: () => big }],
      contextCompaction: { maxContextTokens: 800 },
    });

    const response = await agent.chat('hi');

    expect(response.content).toBe('partialdone');
    expect(handler).not.toHaveBeenCalled();
    // 4 次请求：工具轮 ×2 + 截断轮 + 续写轮。
    expect(chat).toHaveBeenCalledTimes(4);
  });
});
