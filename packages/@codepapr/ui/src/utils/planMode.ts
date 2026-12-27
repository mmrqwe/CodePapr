import type { QuestionData, QuestionOption } from '@codepapr/types';
import type { UIMessage } from '../store/internals/types';
import type { WorkMode } from './agentPrompts';
import type { Lang } from './i18n';

export interface PlanFollowUpAction {
  id: string;
  label: string;
  prompt: string;
  mode: WorkMode;
  /** 触发回答的源消息 id（用于标记已答状态）。 */
  sourceMessageId?: string;
}

export { parseDecisionOptionCards, type ParsedDecisionCards } from './decisionCards';

/** Only the reply immediately following an answered card may reopen it. */
export function answeredQuestionBefore(messages: readonly UIMessage[], cut: number) {
  const previous = messages[cut - 1];
  const reply = messages[cut];
  return reply?.role === 'user' && !reply.synthetic && previous?.role === 'assistant'
    && previous.questionAnswered ? previous : undefined;
}

// Only a standalone, unqualified choice may start implementation. A negation
// blacklist misses words such as "Disapprove" and phrases such as "待批准".
const APPROVAL_LABEL = /^(?:批准(?:实施|實施|执行|執行|方案|计划|計畫)?|(?:开始|開始|确认|確認|立即|同意|直接)(?:实施|實施|执行|執行)|(?:按计划执行|按計畫執行|执行方案|執行方案|执行计划|執行計畫)|approve(?: the plan| and (?:proceed|implement|execute))?|proceed(?: with (?:the )?plan)?|go ahead|start (?:executing|implementation)|execute the plan)[.!。！]?$/i;

export function isApprovalAnswer(labels: string[], customText?: string, multiple?: boolean): boolean {
  return labels.length === 1 && !multiple && !customText?.trim() &&
    APPROVAL_LABEL.test(labels[0].trim().replace(/\s+/g, ' '));
}

/**
 * 统一的「回答后续动作」构建器：question 工具与旧版决策卡片共用。
 * 使用完整问题文本（而非截断的 header），支持单选与多选。
 */
export function buildQuestionAnswerAction(params: {
  question: QuestionData;
  selected?: QuestionOption[];
  customText?: string;
  lang: Lang | undefined;
  sourceMessageId?: string;
}): PlanFollowUpAction {
  const { question, selected = [], customText, lang, sourceMessageId } = params;
  const labels = selected.map((option) => option.label).filter(Boolean);
  const trimmedCustom = customText?.trim() || '';
  const joined = labels.join('、');
  const joinedEn = labels.join('", "');

  const hasOptions = labels.length > 0;
  const hasCustom = trimmedCustom.length > 0;
  const approved = isApprovalAnswer(labels, trimmedCustom, question.multiple);

  switch (lang ?? 'zh-CN') {
    case 'zh-TW': {
      let label = '';
      let prompt = '';
      if (approved) {
        label = `選擇了「${joined}」`;
        prompt = `用戶對問題「${question.question}」的回答：選擇了「${joined}」。該選擇即為執行授權：用戶已批准當前方案，請立即按既定 Plan開始實施——不要重複輸出 Plan，不要再調用 question 請求確認，直到完成或遇到真實阻塞為止。`;
      } else if (hasOptions && hasCustom) {
        label = `選擇了「${joined}」，補充：「${trimmedCustom}」`;
        prompt = `用戶對問題「${question.question}」的回答：選擇了「${joined}」，並補充了想法：「${trimmedCustom}」。請基於這些輸入收斂並輸出最終 Plan，然後停止並等待用戶指示；不要開始執行，也不要就同一決策反覆提問。`;
      } else if (hasCustom) {
        label = `自訂回答：「${trimmedCustom}」`;
        prompt = `用戶對問題「${question.question}」的自訂回答：「${trimmedCustom}」。請基於該回答收斂並輸出最終 Plan，然後停止並等待用戶指示；不要開始執行，也不要就同一決策反覆提問。`;
      } else {
        label = `選擇了「${joined}」`;
        prompt = `用戶對問題「${question.question}」的回答：選擇了「${joined}」。請基於這個選擇收斂並輸出最終 Plan，然後停止並等待用戶指示；不要開始執行，也不要就同一決策反覆提問。`;
      }
      return {
        id: `question-${question.question}-${joined}-${trimmedCustom}`,
        label,
        prompt,
        mode: 'plan',
        sourceMessageId,
      };
    }
    case 'en': {
      let label = '';
      let prompt = '';
      if (approved) {
        label = `Approved: "${joinedEn}"`;
        prompt = `Answer to question "${question.question}": chose "${joinedEn}". This selection IS the approval to execute — start implementing the agreed plan immediately: do not restate the plan, do not ask again via the question tool, and keep going until done or genuinely blocked.`;
      } else if (hasOptions && hasCustom) {
        label = `Chose "${joinedEn}" with note: "${trimmedCustom}"`;
        prompt = `Answer to question "${question.question}": chose "${joinedEn}", and added custom note: "${trimmedCustom}". Refine and output the final plan based on this input, then stop and wait for the user's instruction. Do not start execution, and do not re-ask about the same decision.`;
      } else if (hasCustom) {
        label = `Custom answer: "${trimmedCustom}"`;
        prompt = `Custom answer to question "${question.question}": "${trimmedCustom}". Refine and output the final plan based on this answer, then stop and wait for the user's instruction. Do not start execution, and do not re-ask about the same decision.`;
      } else {
        label = `Chose "${joinedEn}"`;
        prompt = `Answer to question "${question.question}": chose "${joinedEn}". Refine and output the final plan based on that choice, then stop and wait for the user's instruction. Do not start execution, and do not re-ask about the same decision.`;
      }
      return {
        id: `question-${question.question}-${joinedEn}-${trimmedCustom}`,
        label,
        prompt,
        mode: 'plan',
        sourceMessageId,
      };
    }
    case 'zh-CN':
    default: {
      let label = '';
      let prompt = '';
      if (approved) {
        label = `选择了「${joined}」`;
        prompt = `用户对问题「${question.question}」的回答：选择了「${joined}」。该选择即为执行授权：用户已批准当前方案，请立即按既定 Plan开始实施——不要重复输出 Plan，不要再调用 question 请求确认，直到完成或遇到真实阻塞为止。`;
      } else if (hasOptions && hasCustom) {
        label = `选择了「${joined}」，补充：「${trimmedCustom}」`;
        prompt = `用户对问题「${question.question}」的回答：选择了「${joined}」，并补充了想法：「${trimmedCustom}」。请基于这些输入收敛并输出最终 Plan，然后停止并等待用户指示；不要开始执行，也不要就同一决策反复提问。`;
      } else if (hasCustom) {
        label = `自定义回答：「${trimmedCustom}」`;
        prompt = `用户对问题「${question.question}」的自定义回答：「${trimmedCustom}」。请基于该回答收敛并输出最终 Plan，然后停止并等待用户指示；不要开始执行，也不要就同一决策反复提问。`;
      } else {
        label = `选择了「${joined}」`;
        prompt = `用户对问题「${question.question}」的回答：选择了「${joined}」。请基于这个选择收敛并输出最终 Plan，然后停止并等待用户指示；不要开始执行，也不要就同一决策反复提问。`;
      }
      return {
        id: `question-${question.question}-${joined}-${trimmedCustom}`,
        label,
        prompt,
        mode: 'plan',
        sourceMessageId,
      };
    }
  }
}

type Answer = {
  question: QuestionData;
  selected: QuestionOption[];
  customText: string;
};

export function buildQuestionAnswers(answers: Answer[], lang: Lang, sourceMessageId: string): PlanFollowUpAction {
  if (answers.length === 1) return buildQuestionAnswerAction({ ...answers[0], lang, sourceMessageId });
  // Multiple decisions are feedback, never a standalone authorization to act.
  const lines = answers.map(({ question, selected, customText }, index) => {
    const text = [...selected.map((option) => option.label), customText].filter(Boolean).join(lang === 'en' ? ', ' : '、');
    return `${index + 1}. ${question.question}\n${text}`;
  });
  const label = lines.join('\n\n');
  const instruction = lang === 'en'
    ? 'Use these answers to refine the plan, then wait for my instructions. Do not start execution.'
    : lang === 'zh-TW'
      ? '根據以上回答完善計畫，然後等待我的指示。不要開始執行。'
      : '根据以上回答完善计划，然后等待我的指示。不要开始执行。';
  return {
    id: `questions-${sourceMessageId}`, sourceMessageId, mode: 'plan',
    label, prompt: `${label}\n\n${instruction}`,
  };
}
