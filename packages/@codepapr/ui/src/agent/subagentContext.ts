import {
  resolveToolContextOverrides,
  SUMMARY_INPUT_RATIO,
  type SubagentSessionDeps,
  type SubagentSessionResult,
  type ToolContextConfig,
} from '@codepapr/core';
import { buildProviderInstance } from '../store/internals/providerFactory';
import type { Lang, Settings } from '../store/internals/types';
import { profileContextWindow, resolveChatProviderRoute } from '../store/internals/workerSettings';
import { createSubagentSummarizer } from '../utils/compactorRunner';
import type { WorkerAgentSettings } from './agentWorkerProtocol';

export function buildToolContextConfig(settings: Settings | WorkerAgentSettings): ToolContextConfig {
  return {
    defaultMode: settings.toolContextDefaultMode,
    overrides: resolveToolContextOverrides(settings.toolContextOverrides),
    summaryMaxChars: settings.toolContextSummaryMaxChars,
    autoThresholdChars: settings.toolContextAutoThresholdChars,
  };
}

export type SubagentContext = Pick<SubagentSessionDeps,
  'provider' | 'providerName' | 'toolContextConfig' | 'compaction' | 'onRequestUsage'>;

/** Follow the resolved tier, including fallback to primary. One gateway session per run, stable across tool rounds. */
export function buildSubagentContext(
  settings: Settings | WorkerAgentSettings,
  tier: SubagentSessionResult['tier'],
  runId: string,
  parentId?: string,
  lang: Lang = settings.lang ?? 'zh-CN',
  onRequestUsage?: SubagentSessionDeps['onRequestUsage'],
): SubagentContext {
  const route = resolveChatProviderRoute(settings, tier);
  const sessionId = parentId ? `${parentId}:subagent:${runId}${tier === 'mentor' ? ':mentor' : ''}` : undefined;
  return {
    provider: buildProviderInstance(route, sessionId),
    providerName: route.provider,
    onRequestUsage,
    toolContextConfig: buildToolContextConfig(settings),
    compaction: {
      windowTokens: profileContextWindow(settings, tier),
      summaryInputTokens: Math.floor(profileContextWindow(settings, settings.compactionModel) * SUMMARY_INPUT_RATIO),
      summarize: createSubagentSummarizer(settings, lang, onRequestUsage),
    },
  };
}
