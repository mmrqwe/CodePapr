import { afterEach, beforeEach, vi } from 'vitest';
import type { IMessage } from '@codepapr/types';
import { createDefaultMcpSettings, normalizeMcpSettings, type McpSettings } from '../../utils/mcpTypes';
import type { AgentWorkerToMainMessage, MainToAgentWorkerMessage } from '../agentWorkerProtocol';
import { WorkerBackedAgent, type WorkerBackedAgentConfig } from '../WorkerBackedAgent';
import type { AgentRuntimeTransport } from '../agentRuntimeHost';

const agents: WorkerBackedAgent[] = [];

function makeMcpSearchSettings(): McpSettings {
  const base = createDefaultMcpSettings();
  return {
    ...base,
    enabled: true,
    exposeTools: true,
    servers: base.servers.map((server) =>
      server.id === 'search' ? { ...server, enabled: true } : server
    ),
  };
}

export class MockWorker {
  static instances: MockWorker[] = [];

  readonly messages: MainToAgentWorkerMessage[] = [];
  terminated = false;
  private messageListeners: Array<(event: MessageEvent<AgentWorkerToMainMessage>) => void> = [];
  private errorListeners: Array<(event: ErrorEvent) => void> = [];

  constructor() {
    MockWorker.instances.push(this);
  }

  addEventListener(type: string, listener: (event: never) => void): void {
    if (type === 'message') {
      this.messageListeners.push(listener as (event: MessageEvent<AgentWorkerToMainMessage>) => void);
    } else if (type === 'error') {
      this.errorListeners.push(listener as (event: ErrorEvent) => void);
    }
  }

  postMessage(message: MainToAgentWorkerMessage): void {
    this.messages.push(message);
  }

  terminate(): void {
    this.terminated = true;
  }

  emit(message: AgentWorkerToMainMessage): void {
    const event = { data: message } as MessageEvent<AgentWorkerToMainMessage>;
    for (const listener of this.messageListeners) {
      listener(event);
    }
  }

  emitError(message: string): void {
    const event = { message, filename: '', lineno: 0, colno: 0 } as ErrorEvent;
    for (const listener of this.errorListeners) {
      listener(event);
    }
  }
}

export class MockSidecarTransport implements AgentRuntimeTransport {
  static instances: MockSidecarTransport[] = [];
  readonly kind = 'sidecar' as const;
  readonly messages: MainToAgentWorkerMessage[] = [];
  terminated = false;
  killed = false;
  unresponsive = false;
  ownsRequest?: (id: string) => boolean;
  setRequestOwner(ownsRequest: (id: string) => boolean) {
    this.ownsRequest = ownsRequest;
  }
  private messageListeners: Array<(message: AgentWorkerToMainMessage) => void> = [];

  constructor() {
    MockSidecarTransport.instances.push(this);
  }

  post(message: MainToAgentWorkerMessage): void {
    this.messages.push(message);
  }

  addMessageListener(listener: (message: AgentWorkerToMainMessage) => void): void {
    this.messageListeners.push(listener);
  }

  addErrorListener(): void {}

  emit(message: AgentWorkerToMainMessage): void {
    for (const listener of this.messageListeners) listener(message);
  }

  terminate(options?: { kill?: boolean; unresponsive?: boolean }): void {
    this.terminated = true;
    this.killed = options?.kill === true;
    this.unresponsive = options?.unresponsive === true;
  }
}

export function createAgent(
  initialMessages: IMessage[] = [],
  overrides?: {
    multimodalEnabled?: boolean;
    mcpSearch?: boolean;
    transport?: AgentRuntimeTransport;
    mode?: 'ask' | 'plan' | 'agent' | 'app';
    minimal?: boolean;
    model?: string;
    rulesSection?: string;
    skillDefinitions?: WorkerBackedAgentConfig['runtime']['skillDefinitions'];
    transformToolResult?: WorkerBackedAgentConfig['transformToolResult'];
    onMidLoopCompactionCommit?: () => Promise<void>;
    onRefreshBootstrap?: () => Promise<string>;
  }
): WorkerBackedAgent {
  const agent = new WorkerBackedAgent({
    sessionId: 'session-1',
    workspacePath: '/tmp/codepapr-worker-agent-test',
    initialMessages,
    settings: {
      apiMode: 'deepseek',
      ...(overrides?.minimal ? { agentToolProfile: 'minimal' as const } : {}),
      apiFormat: 'openai',
      provider: 'deepseek',
      baseURL: 'https://example.invalid',
      apiKey: 'test-key',
      model: overrides?.model ?? 'deepseek-test',
      fastModelEnabled: true,
      fastModel: 'deepseek-fast',
      temperature: 0,
      maxTokens: 1024,
      maxToolRounds: 500,
      thinkingEnabled: true,
      thinkingEffort: 'max',
      thinkingBudgetTokens: 4096,
      thinkingPayload: 'thinking',
      lang: 'zh-CN',
      mentorEnabled: false,
      mentorModel: '',
      mentorBaseURL: '',
      mentorApiKey: '',
      mentorApiFormat: 'openai',
      mentorMaxTokens: 10000,
      mentorThinkingEnabled: false,
      mentorThinkingEffort: '',
      mentorThinkingBudgetTokens: 4096,
      mentorThinkingPayload: 'reasoning',
      exploreTopP: 0.9,
      exploreMaxTokens: 393_216,
      exploreThinkingEnabled: true,
      exploreTemperature: 0.5,
      exploreMaxToolRounds: 200,
      exploreMaxDepth: 2,
      exploreModelTier: 'fast',
      scoutTopP: 0.9,
      scoutMaxTokens: 400000,
      scoutThinkingEnabled: false,
      scoutTemperature: 0.3,
      scoutMaxToolRounds: 200,
      scoutMaxDepth: 2,
      scoutModelTier: 'fast',
      appSubAgentModelTier: 'primary',
      appSubAgentThinkingEnabled: false,
      appSubAgentMaxToolRounds: 50,
      mcp: overrides?.mcpSearch ? makeMcpSearchSettings() : normalizeMcpSettings(),
      graphToolTimeoutMs: 600_000,
      toolIpcTimeoutMs: 120_000,
      streamIdleTimeoutMs: 300_000,
      multimodalEnabled: overrides?.multimodalEnabled ?? false,
      multimodalModelTier: 'all',
      toolOutputInterceptChars: 30_000,
      toolOutputOffloadChars: 50_000,
      toolOutputCeilingChars: 150_000,
      toolOutputPreviewChars: 2_000,
      toolOutputMiddleKeepChars: 20_000,
      toolContextDefaultMode: 'auto',
      toolContextOverrides: {},
      toolContextSummaryMaxChars: 500,
      toolContextAutoThresholdChars: 5_000,
      maxContextTokens: 500_000,
      compactionModel: 'fast',
      compactionMaxTokens: 8_000,
      compactionTemperature: 0.1,
    },
    providerName: 'deepseek',
    model: overrides?.model ?? 'deepseek-test',
    systemPrompt: 'test system prompt',
    parameters: {
      temperature: 0,
      topP: 0.9,
      maxTokens: 1024,
      thinkingEnabled: true,
      reasoningEffort: 'max',
    },
    runtime: {
      ...(overrides?.mode ? { mode: overrides.mode } : {}),
      ...(overrides?.rulesSection ? { rulesSection: overrides.rulesSection } : {}),
      ...(overrides?.skillDefinitions ? { skillDefinitions: overrides.skillDefinitions } : {}),
    },
    ...(overrides?.transport ? { transport: overrides.transport } : {}),
    transformToolResult: overrides?.transformToolResult,
    onMidLoopCompactionCommit: overrides?.onMidLoopCompactionCommit,
    onRefreshBootstrap: overrides?.onRefreshBootstrap,
  });
  agents.push(agent);
  return agent;
}

type ChatWorkerMessage = Extract<MainToAgentWorkerMessage, { type: 'chat' }>;

/** The constructor posts an 'init' message before any chat, so tests must
 *  filter for chat messages instead of indexing raw worker messages. */
export function chatMessages(worker: MockWorker | undefined): ChatWorkerMessage[] {
  return (worker?.messages ?? []).filter((m): m is ChatWorkerMessage => m.type === 'chat');
}

export function useWorkerAgentFixture() {
  beforeEach(() => {
    vi.useFakeTimers();
    MockWorker.instances = [];
    MockSidecarTransport.instances = [];
    vi.stubGlobal('Worker', MockWorker);
  });

  afterEach(() => {
    for (const agent of agents.splice(0)) agent.destroy();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
}
