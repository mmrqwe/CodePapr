import { evaluateGoalCondition, GoalRunner, serializeGoalState, type GoalRunnerCallbacks } from '@codepapr/core';
import type { GoalCondition, GoalRunnerState, ICacheStatistics } from '@codepapr/types';
import { invoke } from '@tauri-apps/api/core';
import { runForegroundCommand } from '../../tools/runForegroundCommand';
import type { UiTaskToolContext } from '../../tools/uiTaskTool';
import { runVerifierSubagent, type VerifierModelTier } from '../../utils/verifierRunner';
import { useGoalStore } from '../goalStore';
import type { Settings } from './types';

interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

interface GoalTurn {
  condition: GoalCondition;
  userGoalText: string;
  settings: Settings;
  workspacePath: string;
  verifier: UiTaskToolContext | undefined;
  onVerifierUsage: (tier: VerifierModelTier, usage: ICacheStatistics) => void;
  turnSignal: AbortSignal;
  runWorkerTurn: GoalRunnerCallbacks['runWorkerTurn'];
  compact: (signal: AbortSignal) => Promise<void>;
}

export async function runGoalTurn({
  condition, userGoalText, settings, workspacePath, verifier, onVerifierUsage, turnSignal, runWorkerTurn, compact,
}: GoalTurn): Promise<GoalRunnerState> {
  turnSignal.throwIfAborted();
  const goal = useGoalStore.getState;
  goal().setGoalActive(condition, userGoalText);
  const controller = goal().goalAbortController!;
  const { signal } = controller;
  const abort = () => controller.abort();
  const ownsGoal = () => goal().goalAbortController === controller;
  turnSignal.addEventListener('abort', abort, { once: true });
  let pending = Promise.resolve();
  try {
    const runner = new GoalRunner({
      condition,
      userGoalText,
      lang: settings.lang,
      limits: { maxIterations: settings.goalMaxIterations, planFirst: condition.planFirst },
      callbacks: {
        runWorkerTurn,
        isAborted: () => signal.aborted,
        onStateChange: (state) => {
          if (ownsGoal()) goal().setGoalState(state);
        },
        onCompaction: () => compact(signal),
        runVerifier: async (transcript, conditionResult, workerContent) => {
          signal.throwIfAborted();
          if (!verifier) throw new Error('Verifier context is unavailable');
          const result = await runVerifierSubagent(verifier, {
            transcript, workerContent, conditionResult,
            goalText: condition.humanReadable,
            isSubjective: condition.clauses.length === 0,
            strictness: condition.strictness,
            lang: settings.lang ?? 'zh-CN',
            iteration: runner.getState().iteration,
            maxIterations: settings.goalMaxIterations,
            settings,
            primaryModel: settings.model,
            abortSignal: signal,
          });
          if (result.cacheStats) onVerifierUsage(result.tier ?? 'primary', result.cacheStats);
          return result.verdict;
        },
        evaluateCondition: () => evaluateGoalCondition(condition, workspacePath, {
          runCommand: async (ws, command, args) => {
            const result = await runForegroundCommand<CommandResult>('run_workspace_command', {
              workspacePath: ws, command, args, timeoutSeconds: 120,
            }, signal);
            signal.throwIfAborted();
            return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr, timedOut: result.timedOut };
          },
        }),
        writeGoalState: (state) => {
          const content = serializeGoalState(state, condition, userGoalText);
          // A delayed "running" write must never replace the terminal state.
          const write = pending.then(async () => {
            await invoke('write_text_file', { workspacePath, relativePath: '.CodePapr/goal-state.md', content });
          });
          pending = write.catch(() => undefined);
          return write;
        },
      },
    });
    return await runner.run();
  } finally {
    turnSignal.removeEventListener('abort', abort);
    await pending;
    if (ownsGoal()) goal().clearGoal();
  }
}

export function goalStatusLine(state: GoalRunnerState, lang: Settings['lang']): string {
  const isEn = lang === 'en';
  const isTw = lang === 'zh-TW';
  if (state.status === 'satisfied') {
    return isEn
      ? `✅ Goal satisfied (${state.iteration} iterations, ${Math.round(state.elapsedMs / 1000)}s)`
      : isTw
        ? `✅ 目標達成（${state.iteration} 輪，${Math.round(state.elapsedMs / 1000)} 秒）`
        : `✅ 目标达成（${state.iteration} 轮，${Math.round(state.elapsedMs / 1000)} 秒）`;
  } else if (state.status === 'interrupted') {
    return isEn ? '⏹ Goal interrupted by user.' : isTw ? '⏹ 目標已中斷。' : '⏹ 目标已中断。';
  } else if (state.status === 'awaiting_input') {
    return isEn
      ? '❓ Goal paused — the agent needs your answer to continue.'
      : isTw
        ? '❓ 目標暫停——代理需要你先回答問題。'
        : '❓ 目标暂停——代理需要你先回答问题。';
  } else if (state.status === 'limit_exceeded') {
    const rounds = state.iteration;
    return isEn
      ? `⚠ Goal reached its round limit (${rounds}).`
      : isTw
        ? `⚠ Goal 已達到迭代輪數上限（${rounds} 輪）`
        : `⚠ Goal 已达到迭代轮数上限（${rounds} 轮）`;
  } else {
    return isEn
      ? `❌ Goal error: ${state.error ?? 'unknown'}`
      : isTw ? `❌ 目標出錯：${state.error ?? '未知'}` : `❌ 目标出错：${state.error ?? '未知'}`;
  }
}
