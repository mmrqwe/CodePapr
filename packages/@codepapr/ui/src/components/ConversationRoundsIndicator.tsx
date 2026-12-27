import { memo, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useAgentStore, type UIMessage } from '../store/agentStore';
import { getTranslation } from '../utils/i18n';
import { buildUserMessageTitleSource } from '../utils/taskTitle';

interface Props {
  messages: readonly UIMessage[];
  roundStarts: readonly number[];
  currentRoundIndex: number; // 1-based
  onScrollToMessage: (id: string) => void;
}

const MAX_TICKS = 33;
const ROW_HEIGHT = 32;
const PAGE = 12; // 420px panel less its header
const BUFFER = 4;

function RoundList({
  messages, roundStarts, currentRoundIndex, onScrollToMessage, label, focus,
}: Props & { label: string; focus: boolean }) {
  const lang = useAgentStore((s) => s.settings.lang);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const count = roundStarts.length;
  const [cursor, setCursor] = useState(currentRoundIndex - 1);
  const [first, setFirst] = useState(Math.max(0, currentRoundIndex - 1 - PAGE / 2));
  const start = Math.max(0, Math.min(first, count - PAGE) - BUFFER);
  const end = Math.min(count, start + PAGE + 2 * BUFFER);
  const active = Math.min(Math.max(cursor, start), end - 1);

  useLayoutEffect(() => {
    const el = list.current!;
    if (focus) el.focus({ preventScroll: true });
    const height = el.clientHeight || ROW_HEIGHT * PAGE;
    const index = Math.min(count - 1, Math.max(0, currentRoundIndex - 1));
    el.scrollTop = Math.max(0, (index + 0.5) * ROW_HEIGHT - height / 2);
    setFirst(Math.floor(el.scrollTop / ROW_HEIGHT));
    setCursor(index);
  }, [count, currentRoundIndex, focus]);

  function handleKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
    const el = event.currentTarget;
    const height = el.clientHeight || ROW_HEIGHT * PAGE;
    const page = Math.max(1, Math.floor(height / ROW_HEIGHT));
    let next = active;
    switch (event.key) {
      case 'Home': next = 0; break;
      case 'End': next = count - 1; break;
      case 'PageUp': next -= page; break;
      case 'PageDown': next += page; break;
      case 'ArrowUp': next--; break;
      case 'ArrowDown': next++; break;
      case ' ':
      case 'Enter':
        event.preventDefault();
        onScrollToMessage(messages[roundStarts[active]].id);
        return;
      default: return;
    }
    event.preventDefault();
    next = Math.max(0, Math.min(next, count - 1));
    if (next * ROW_HEIGHT < el.scrollTop) el.scrollTop = next * ROW_HEIGHT;
    else if ((next + 1) * ROW_HEIGHT > el.scrollTop + height) el.scrollTop = (next + 1) * ROW_HEIGHT - height;
    setCursor(next);
    setFirst(Math.floor(el.scrollTop / ROW_HEIGHT));
  }

  return (
    <div
      ref={list} className="rounds-panel-list" role="listbox" aria-label={label}
      tabIndex={0} aria-activedescendant={`${id}-${active}`}
      onKeyDown={handleKey}
      onScroll={(e) => setFirst(Math.floor(e.currentTarget.scrollTop / ROW_HEIGHT))}
    >
      <div style={{ paddingTop: start * ROW_HEIGHT, paddingBottom: (count - end) * ROW_HEIGHT }}>
        {roundStarts.slice(start, end).map((messageIndex, offset) => {
          const i = start + offset;
          const msg = messages[messageIndex];
          const source = buildUserMessageTitleSource(msg.content, msg.attachedFiles, msg.images?.length ?? 0, lang);
          const title = source.slice(0, 180).split('\n', 1)[0];
          const current = currentRoundIndex === i + 1;
          return (
            <div
              key={msg.id} id={`${id}-${i}`} role="option"
              aria-posinset={i + 1} aria-setsize={count} aria-selected={i === active}
              aria-current={current ? 'true' : undefined} style={{ height: ROW_HEIGHT }}
              className={`rounds-panel-item${current ? ' current' : ''}`}
              onClick={() => onScrollToMessage(msg.id)}
            >
              <span className="rounds-panel-num">#{i + 1}</span>
              <span className="rounds-panel-text" title={title}>{title}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export const ConversationRoundsIndicator = memo(function ConversationRoundsIndicator(props: Props) {
  const lang = useAgentStore((s) => s.settings.lang);
  const trigger = useRef<HTMLButtonElement>(null);
  const [mode, setMode] = useState<'preview' | 'focus' | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const count = props.roundStarts.length;
  const cancelHide = () => clearTimeout(timer.current);
  useEffect(() => cancelHide, []);
  if (count < 2) return null;

  const ticks = Math.min(MAX_TICKS, count);
  const height = Math.max(40, (ticks - 1) * 6 + 4);
  const current = Math.min(count, Math.max(1, props.currentRoundIndex));
  const activeTick = Math.round((current - 1) / (count - 1) * (ticks - 1));
  const t = getTranslation(lang);
  const label = t.roundsPanelTitle.replace('{{count}}', String(count));

  function scheduleHide() {
    cancelHide();
    timer.current = setTimeout(() => setMode((prev) => prev === 'preview' ? null : prev), 200);
  }

  function close() {
    cancelHide();
    if (mode === 'focus') trigger.current?.focus({ preventScroll: true });
    setMode(null);
  }

  return (
    <>
      <button
        ref={trigger} type="button" className="rounds-indicator-bar" style={{ height }}
        aria-label={label} aria-haspopup="listbox" aria-expanded={!!mode}
        onMouseEnter={() => { cancelHide(); setMode((prev) => prev ?? 'preview'); }}
        onMouseLeave={scheduleHide}
        onClick={() => setMode('focus')}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            setMode('focus');
          } else if (e.key === 'Escape') close();
        }}
      >
        {Array.from({ length: ticks }, (_, i) => (
          <span
            key={i} className={`rounds-indicator-tick${i === activeTick ? ' current' : ''}`}
            style={{ top: 2 + i * (height - 4) / (ticks - 1) }}
          />
        ))}
      </button>
      {mode && (
        <div
          className="rounds-panel" onMouseEnter={cancelHide} onMouseLeave={scheduleHide}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget)) setMode(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              close();
            }
          }}
        >
          <div className="rounds-panel-header">
            <span className="rounds-panel-title">{label}</span>
            <button type="button" aria-label={t.appModalClose} className="rounds-panel-close" onClick={close}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="h-3.5 w-3.5">
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
          </div>
          <RoundList
            {...props} label={label} focus={mode === 'focus'}
            onScrollToMessage={(id) => { close(); props.onScrollToMessage(id); }}
          />
        </div>
      )}
    </>
  );
});
