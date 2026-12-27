import { useId, useRef, useState } from 'react';
import type { QuestionData } from '@codepapr/types';
import type { QuestionChoice } from '../../store/internals/types';
import { getTranslation } from '../../utils/i18n';
import { MessageContent } from './MessageContent';
import type { Lang } from './utils';

type Props = {
  question: QuestionData;
  lang: Lang;
  disabled: boolean;
  answered: boolean;
  selection: QuestionChoice;
  onChange: (value: QuestionChoice) => void;
  onSubmit: () => void;
  onOpenWorkspacePath?: (path: string) => void;
};

export function QuestionCard({
  question, lang, disabled, answered, selection, onChange, onSubmit, onOpenWorkspacePath,
}: Props) {
  const t = getTranslation(lang);
  const title = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const options = question.options ?? [];
  const multiple = question.multiple && options.length > 0;
  const [custom, setCustom] = useState(() => !multiple && !!selection.text);
  const { indices, text } = selection;
  const input = useRef<HTMLInputElement>(null);

  function choose(index: number) {
    if (answered || disabled) return;
    setCustom(false);
    const next = indices.includes(index)
      ? indices.filter((value) => value !== index)
      : multiple ? [...indices, index] : [index];
    onChange({ indices: next, text: multiple ? text : '' });
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.defaultPrevented || event.key !== 'Enter' || event.shiftKey
      || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat) onSubmit();
  };

  const renderIndicator = (isSelected: boolean) => (
    <span
      className={`mt-0.5 flex h-3.5 w-3.5 flex-shrink-0 items-center justify-center border transition-colors ${
        multiple ? 'rounded' : 'rounded-full'
      } ${isSelected ? 'bg-info text-on-info border-info' : 'border-line-strong'}`}
    >
      {isSelected &&
        (multiple ? (
          <svg viewBox="0 0 10 10" className="h-2 w-2" fill="none" stroke="currentColor" strokeWidth="1.8">
            <path d="M1.5 5.5 4 8 8.5 2.5" />
          </svg>
        ) : (
          <span className="h-1.5 w-1.5 rounded-full bg-white" />
        ))}
    </span>
  );

  return (
    <div role="group" aria-labelledby={title} className="overflow-hidden rounded-xl border border-line bg-raised">
      <div className="flex flex-wrap items-center gap-2 border-b border-line bg-base/60 px-3.5 py-2">
        <span className="inline-flex flex-shrink-0 items-center rounded bg-info-bg px-1.5 py-0.5 text-[10px] font-semibold text-info">
          {answered ? t.planQuestionAnswered : t.planDecisionTag}
        </span>
        <h4 id={title} className="min-w-0 flex-1 [overflow-wrap:anywhere] text-[13px] font-semibold text-fg">{question.question}</h4>
        {multiple && !answered && (
          <span className="flex-shrink-0 rounded border border-line px-1.5 py-0.5 text-[10px] text-fg-muted">
            {t.planMultiSelectHint}
          </span>
        )}
      </div>
      {question.note && (
        <div className="border-b border-line px-3.5 py-2">
          <MessageContent
            content={question.note}
            lang={lang}
            onOpenWorkspacePath={onOpenWorkspacePath}
          />
        </div>
      )}
      {options.length > 0 && (
        <div className="p-1.5">
          {options.map((option, index) => {
            const isSelected = indices.includes(index);
            return (
              <button
                key={`${question.question}-${index}`}
                type="button"
                disabled={disabled || answered}
                aria-pressed={isSelected}
                onClick={() => choose(index)}
                className={`flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                  isSelected ? 'bg-info-bg' : 'hover:bg-hover'
                }`}
              >
                {renderIndicator(isSelected)}
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  <span className={`block text-[13px] font-medium ${isSelected ? 'text-info' : 'text-fg'}`}>
                    {option.label}
                  </span>
                  {option.description && (
                    <span className="mt-0.5 block whitespace-pre-wrap text-xs leading-relaxed text-fg-muted">
                      {option.description}
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      )}
      {!answered && (
        <div className="px-2.5 pb-2.5">
          {custom || multiple || !options.length ? (
            <>
              {!!options.length && (
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-xs text-fg-muted">{t.planCustomInputOptionalHint}</span>
                  {!multiple && (
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => {
                        onChange({ indices: [], text: '' });
                        setCustom(false);
                        requestAnimationFrame(() => toggle.current?.focus());
                      }}
                      className="text-xs text-fg-muted hover:text-fg"
                    >
                      {t.planCustomInputCancel}
                    </button>
                  )}
                </div>
              )}
              <input
                ref={input}
                type="text"
                value={text}
                aria-label={t.planCustomInputPlaceholder}
                aria-describedby={title}
                disabled={disabled}
                onChange={(event) => onChange({ indices, text: event.target.value })}
                onKeyDown={handleKeyDown}
                placeholder={t.planCustomInputPlaceholder}
                className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-dim focus:border-accent focus:outline-none"
              />
            </>
          ) : (
            <button
              ref={toggle}
              type="button"
              disabled={disabled}
              onClick={() => {
                setCustom(true);
                onChange({ indices: [], text: '' });
                requestAnimationFrame(() => input.current?.focus());
              }}
              className="flex w-full items-center gap-2 rounded-lg px-1.5 py-2 text-left text-xs text-fg-muted hover:bg-hover disabled:opacity-50"
            >
              <span aria-hidden="true">+</span>
              {t.planCustomInputToggle}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
