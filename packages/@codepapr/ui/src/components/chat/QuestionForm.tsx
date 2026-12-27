import type { QuestionData } from '@codepapr/types';
import { getActiveWorkspaceRevision, useAgentStore } from '../../store/agentStore';
import type { QuestionChoice } from '../../store/internals/types';
import { getTranslation } from '../../utils/i18n';
import { buildQuestionAnswers, isApprovalAnswer, type PlanFollowUpAction } from '../../utils/planMode';
import { QuestionCard } from './QuestionCard';
import { DEFAULT_SESSION_INPUT, type Lang } from './utils';

type Props = {
  questions: QuestionData[];
  lang: Lang;
  disabled: boolean;
  answered: boolean;
  sourceMessageId: string;
  onAnswer: (action: PlanFollowUpAction) => void;
  onOpenWorkspacePath?: (path: string) => void;
};

const EMPTY: QuestionChoice = { indices: [], text: '' };

function useQuestionDraft(messageId: string) {
  const revision = getActiveWorkspaceRevision();
  const session = useAgentStore((s) => s.activeSessionId);
  const draft = useAgentStore((s) => session ? s._sessionInputState[session]?.questionDraft : undefined);
  const choices = draft?.messageId === messageId ? draft.choices : {};
  const update = (index: number, choice: QuestionChoice) => {
    const state = useAgentStore.getState();
    if (!session || state.activeSessionId !== session || revision !== getActiveWorkspaceRevision()) return;
    const input = state._sessionInputState[session] ?? DEFAULT_SESSION_INPUT;
    const current = input.questionDraft;
    const next = { ...(current?.messageId === messageId ? current.choices : {}) };
    if (choice.text || choice.indices.length) next[index] = choice;
    else delete next[index];
    state.setSessionInputState(session, {
      ...input, questionDraft: Object.keys(next).length ? { messageId, choices: next } : undefined,
    });
  };
  return { choices, update };
}

// The store claims a whole message when submitting its answer. Keep every
// question in that message editable until a single reply is ready.
export function QuestionForm({
  questions, lang, disabled, answered, sourceMessageId, onAnswer, onOpenWorkspacePath,
}: Props) {
  const t = getTranslation(lang);
  const { choices, update } = useQuestionDraft(sourceMessageId);
  const answers = questions.map((question, index) => {
    const { indices, text } = choices[index] ?? EMPTY;
    const selected = (question.options ?? []).filter((_, i) => indices.includes(i));
    return { question, selected, customText: text.trim() };
  });
  const complete = answers.every((answer) => answer.selected.length || answer.customText);
  const first = answers[0];
  const single = answers.length === 1;
  const approving = single && isApprovalAnswer(
    first.selected.map((option) => option.label), first.customText, first.question.multiple,
  );
  const label = approving ? t.planConfirmExecution
    : single && !first.question.options?.length ? t.planCustomInputSubmit
    : t.planConfirmSelection;
  function submit() {
    if (disabled || answered || !complete) return;
    onAnswer(buildQuestionAnswers(answers, lang, sourceMessageId));
  }

  return (
    <div className="mb-3 space-y-2">
      {questions.map((question, index) => (
        <QuestionCard
          key={index}
          question={question}
          lang={lang}
          disabled={disabled}
          answered={answered}
          selection={choices[index] ?? EMPTY}
          onChange={(value) => update(index, value)}
          onSubmit={submit}
          onOpenWorkspacePath={onOpenWorkspacePath}
        />
      ))}
      {!answered && (
        <button
          type="button"
          disabled={disabled || !complete}
          onClick={submit}
          className={`w-full rounded-lg px-3 py-2 text-[13px] font-semibold transition-opacity disabled:cursor-not-allowed disabled:opacity-50 ${
            complete ? 'bg-accent text-on-accent hover:opacity-90' : 'border border-line bg-base text-fg-dim'
          }`}
        >
          {label}
          {single && first.question.multiple && first.selected.length > 0 ? ` (${first.selected.length})` : ''}
        </button>
      )}
    </div>
  );
}
