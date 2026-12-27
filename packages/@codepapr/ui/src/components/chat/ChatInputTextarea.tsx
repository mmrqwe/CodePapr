import { memo, useId, useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent, type RefObject } from 'react';
import type { Lang } from '../../utils/i18n';
import { ComposerMenu, useSuggestions, type Suggestion, type Trigger } from './ComposerMenu';
import { resolveComposerFilters } from './utils';

interface Props {
  inputRef?: RefObject<HTMLTextAreaElement>;
  value: string;
  placeholder: string;
  workspace: string;
  scope: string;
  lang: Lang;
  onValueChange: (value: string) => void;
  onSubmit: () => void;
  onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
}

/** Keep IME, selection and completions local. Streaming tokens never need to
 *  replace the native input or re-evaluate the list of commands. */
export const ChatInputTextarea = memo(function ChatInputTextarea({
  value, placeholder, workspace, scope, lang, onValueChange, onSubmit, onPaste, inputRef,
}: Props) {
  const internalRef = useRef<HTMLTextAreaElement>(null);
  const ref = inputRef ?? internalRef;
  const id = useId();
  const composing = useRef(false);
  const caret = useRef<number | null>(null);
  const [trigger, setTrigger] = useState<Trigger | null>(null);
  const [index, setIndex] = useState(0);
  const current = trigger?.text === value ? trigger : null;
  const items = useSuggestions(current, workspace, lang);
  const selected = Math.min(index, items.length - 1);
  const item = items[selected];

  useLayoutEffect(() => {
    composing.current = false;
    caret.current = null;
    setTrigger(null);
  }, [scope]);

  useLayoutEffect(() => {
    const input = ref.current;
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 80) + 'px';
    if (caret.current !== null) {
      input.focus({ preventScroll: true });
      input.setSelectionRange(caret.current, caret.current);
      caret.current = null;
    }
  }, [ref, value]);

  const filter = (input: HTMLTextAreaElement) => {
    const { value: text, selectionStart: cursor } = input;
    if (composing.current || cursor !== input.selectionEnd) return;
    const next = resolveComposerFilters(text, cursor);
    setIndex(0);
    if (next.atFilter !== null) {
      setTrigger({ kind: 'mention', text, start: next.atTriggerIndex, cursor, filter: next.atFilter });
    } else if (next.slashFilter !== null) {
      setTrigger({ kind: 'command', text, start: 0, cursor, filter: next.slashFilter });
    } else setTrigger(null);
  };

  const sameCaret = () => current && ref.current?.selectionStart === current.cursor
    && ref.current.selectionEnd === current.cursor;
  const complete = (choice: Suggestion) => {
    if (!current || !sameCaret()) return;
    const before = value.slice(0, current.start + 1) + choice.name;
    const after = value.slice(current.cursor);
    const separator = /^\s/.test(after) ? '' : ' ';
    const text = before + separator + after;
    setTrigger(null);
    if (value !== text) caret.current = before.length + 1;
    else ref.current?.setSelectionRange(before.length + 1, before.length + 1);
    onValueChange(text);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const { key, nativeEvent } = event;
    if (event.defaultPrevented || composing.current || nativeEvent.isComposing || nativeEvent.keyCode === 229) return;
    if (event.shiftKey) return;
    if (key === 'Enter' && event.repeat) {
      event.preventDefault();
      return;
    }
    const active = sameCaret();
    if (trigger && !active) setTrigger(null);
    if (active && key === 'Escape') {
      setTrigger(null);
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (active && item && !event.metaKey && !event.ctrlKey && !event.altKey) {
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        event.preventDefault();
        setIndex(Math.max(0, Math.min(items.length - 1, selected + (key === 'ArrowDown' ? 1 : -1))));
        return;
      }
      const exact = current?.kind === 'command' && current.filter.toLowerCase() === item.name.toLowerCase();
      if (key === 'Tab' || (key === 'Enter' && !exact)) {
        event.preventDefault();
        complete(item);
        return;
      }
    }
    if (key === 'Enter') {
      event.preventDefault();
      setTrigger(null);
      onSubmit();
    }
  };

  return (
    <>
      {item && (
        <ComposerMenu id={id} lang={lang} items={items} selected={selected} onHighlight={setIndex} onSelect={complete} />
      )}
      <textarea
        ref={ref} value={value} placeholder={placeholder}
        aria-label={placeholder} aria-autocomplete="list" aria-controls={item ? id : undefined}
        aria-activedescendant={item ? id + '-' + selected : undefined}
        className="w-full min-h-[44px] max-h-[80px] resize-none overflow-y-auto bg-raised text-[15px] leading-relaxed outline-none placeholder:text-fg-muted"
        onChange={(event) => {
          onValueChange(event.currentTarget.value);
          filter(event.currentTarget);
        }}
        onSelect={() => { if (trigger && !sameCaret()) setTrigger(null); }}
        onBlur={() => { setTrigger(null); composing.current = false; }}
        onCompositionStart={() => { composing.current = true; setTrigger(null); }}
        onCompositionEnd={(event) => { composing.current = false; filter(event.currentTarget); }}
        onKeyDown={handleKeyDown} onPaste={onPaste}
      />
    </>
  );
});
