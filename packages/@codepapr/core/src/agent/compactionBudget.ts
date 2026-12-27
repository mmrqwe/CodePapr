import { estimateTokens } from '@codepapr/common';
import type { IMessage } from '@codepapr/types';
import { describeLogWireMeta, measureLogWireFootprint } from '../context/wireShape';
import {
  deterministicSummary, renderCompactedBlock, roundsFromCoreMessages, SKELETON_Q_MAX_CHARS,
  type CompactionEngineLang, type SkeletonPlan,
} from './compactionEngine';

/** A previous in-turn fold has no user row left. Only trust the exact line
 * marked when it was rendered, and only while there is no newer question. */
export function prepareCompactionSource(
  messages: readonly IMessage[],
  priorFoldedText: string,
  taskLineStart?: unknown,
  metadata = messages.map(row => describeLogWireMeta(row)),
) {
  const rounds = roundsFromCoreMessages(messages);
  let continuedQuestion: string | undefined;
  if (rounds.length === 1 && rounds[0]!.turns.length >= 2 &&
      rounds[0]!.sourceMessageIds[0] !== rounds[0]!.userId &&
      typeof taskLineStart === 'number' && Number.isInteger(taskLineStart) &&
      taskLineStart >= 0 && taskLineStart < priorFoldedText.length &&
      (taskLineStart === 0 || priorFoldedText[taskLineStart - 1] === '\n')) {
    const end = priorFoldedText.indexOf('\n', taskLineStart);
    const line = priorFoldedText.slice(taskLineStart, end < 0 ? undefined : end);
    if (line && line.length <= SKELETON_Q_MAX_CHARS + 32) {
      continuedQuestion = line;
      priorFoldedText = (priorFoldedText.slice(0, taskLineStart) +
        (end < 0 ? '' : priorFoldedText.slice(end + 1))).trim();
    }
  }
  function measureRetainedTokens(boundary: string) {
    // There are at most five round and three in-round candidates, all near
    // the end. Reuse per-message wire metadata, never reserialize the tail.
    let start = messages.length - 1;
    while (start >= 0 && messages[start]!.id !== boundary) start--;
    const size = measureLogWireFootprint(start <= 0 ? metadata : metadata.slice(start));
    return Math.ceil(size.wireBytes / 4) + size.imageTokens;
  }
  return { rounds, priorFoldedText, continuedQuestion, measureRetainedTokens };
}

/** Preserve the active question even on a failed or incomplete summary.
 * Offsets point into the body, never into a language-specific preamble. */
export function renderCompactionBody(
  plan: SkeletonPlan,
  prior: string,
  summary: string | null,
  budget: number,
  lang: CompactionEngineLang,
  separator = '\n',
) {
  const task = plan.questionLine;
  const join = (...parts: string[]) => parts.filter(value => value.trim()).join(separator);
  let body: string;
  if (!plan.needsSummary) {
    body = join(prior, renderCompactedBlock(plan));
  } else {
    const available = budget - (task ? estimateTokens(JSON.stringify(task + separator)) : 0);
    const text = summary
      ? (task ? summary.split('\n').filter(line => line.trim() !== task).join('\n') : summary)
      : join(prior, plan.skeletonText, plan.activityText);
    let history = available > 0 ? text : '';
    if (history && (!summary || estimateTokens(JSON.stringify(history)) > available)) {
      history = deterministicSummary(history, available, lang, true);
    }
    body = join(history, task);
  }
  body = body.trim();
  return { body, taskLineStart: task ? body.lastIndexOf(task) : undefined };
}
