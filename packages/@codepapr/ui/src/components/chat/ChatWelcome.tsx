import type { RefObject } from 'react';
import { IS_LITE } from '../../buildFlavor';
import { getTranslation, type Lang } from '../../utils/i18n';
import type { useSessionDraft } from './useSessionDraft';
import { welcomeCopy } from './welcomeCopy';
import './ChatWelcome.css';

interface Props {
  lang: Lang;
  draft: ReturnType<typeof useSessionDraft>;
  inputRef: RefObject<HTMLTextAreaElement>;
  configured: boolean;
  blocked: boolean;
  roleplayName?: string;
  onConfigure: () => void;
  onProjects?: () => void;
}

const focusRing = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent';

function ProjectButton({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <button type="button" onClick={onClick}
      className={`chat-project inline-flex items-center justify-center gap-2 rounded-xl border border-line bg-raised px-4 py-2 text-sm font-medium text-fg hover:border-accent hover:bg-hover ${focusRing}`}>
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 17V6a2 2 0 0 1 2-2h5l2.5 3H19a2 2 0 0 1 2 2v2M3 19l2.5-8H22l-2.5 8a1.5 1.5 0 0 1-1.5 1H4a1 1 0 0 1-1-1Z" />
      </svg>
      {label}
    </button>
  );
}

export function ChatWelcome({ lang, draft, inputRef, configured, blocked, roleplayName, onConfigure, onProjects }: Props) {
  const t = getTranslation(lang);
  const text = welcomeCopy(lang, draft.mode);
  const title = configured ? roleplayName || text.title : IS_LITE ? 'CodePapr Lite' : 'CodePapr';
  const help = !configured ? text.setup : roleplayName ? text.chat : draft.input ? text.resume : text.hint;
  const project = onProjects && <ProjectButton onClick={onProjects} label={text.projects} />;

  function insert(prompt: string) {
    if (blocked) return;
    draft.setInput(current => {
      if (!current) return prompt;
      return current + (current.endsWith('\n') ? '' : '\n') + prompt;
    });
    const input = inputRef.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      if (input !== document.activeElement) return;
      input.setSelectionRange(input.value.length, input.value.length);
      input.scrollTop = input.scrollHeight;
    });
  }

  return (
    <section aria-labelledby="chat-start" data-chat-scroll="true"
      className="chat-welcome flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain scrollbar-thin scrollbar-stable">
      <div className="chat-welcome-body mx-auto my-auto flex w-full max-w-md shrink-0 flex-col items-center px-4 text-center">
        <div className={!configured ? 'chat-setup' : !roleplayName ? 'chat-intro' : undefined}>
          <img src="/icon.svg" width="72" height="72" alt="" className="mx-auto" />
          <h2 id="chat-start" className="mt-3 max-w-full text-2xl font-semibold tracking-tight text-fg [overflow-wrap:anywhere]">{title}</h2>
          <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-fg-muted">{help}</p>
        </div>
        {!configured ? (
          <div className="chat-configure mt-6 flex flex-wrap items-center justify-center gap-3">
            <button type="button" onClick={onConfigure}
              className={`rounded-xl border border-transparent bg-accent px-5 py-2 text-sm font-semibold text-on-accent hover:shadow-md ${focusRing}`}>
              {t.toSettings}
            </button>
            {project}
          </div>
        ) : !roleplayName && (
          <div className="chat-examples mt-5 grid w-full max-w-sm gap-2">
            {text.examples.map(([label, prompt]) => (
              <button type="button" key={label} onClick={() => insert(prompt)} title={prompt} disabled={blocked}
                className={`group flex min-w-0 items-center justify-between gap-3 rounded-xl border border-line bg-raised px-4 py-3 text-left text-sm font-medium text-fg transition-colors enabled:hover:border-accent enabled:hover:bg-accent-soft disabled:opacity-60 ${focusRing}`}>
                {label}
                <svg viewBox="0 0 20 20" width="16" height="16" fill="none" aria-hidden="true"
                  stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"
                  className="shrink-0 text-fg-muted group-hover:text-accent-text">
                  <path d="M5 5l10 10M6 15h9V6" />
                </svg>
              </button>
            ))}
            {project}
          </div>
        )}
      </div>
    </section>
  );
}
