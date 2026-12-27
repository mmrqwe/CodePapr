import { useCallback, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { isLocalSlashCommand, parseSlashInput } from '@codepapr/core';
import { MAX_QUEUED_PAYLOAD_MIB, MAX_QUEUED_TURNS, useAgentStore } from '../../store/agentStore';
import { toast } from '../../store/toastStore';
import { getTranslation } from '../../utils/i18n';
import { ChatInputTextarea } from './ChatInputTextarea';
import type { UndoTarget } from './ChatUndoDialog';
import { DraftAttachments } from './DraftAttachments';
import { ModeSelector } from './ModeSelector';
import { QueuedMessages } from './QueuedMessages';
import type { useComposerAttachments } from './useComposerAttachments';
import { restoreRejectedDraft, type useSessionDraft } from './useSessionDraft';
import { buildUserPromptWithFiles } from './utils';

interface Props {
  inputRef: RefObject<HTMLTextAreaElement>;
  draft: ReturnType<typeof useSessionDraft>;
  attachments: ReturnType<typeof useComposerAttachments>;
  sessionLock: 'app' | 'coding' | null;
  settingsError: string | null;
  hasHistory: boolean;
  voiceControls: ReactNode;
  onStopVoice: () => void;
  onPreview: (src: string) => void;
  onUndo: (target: UndoTarget) => void;
  onSubmit: ReturnType<typeof useAgentStore.getState>['sendMessage'];
  onOpenProjectSwitcher?: () => void;
  onOpenProjectConfig?: () => void;
}

function pathBasename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

export function ChatComposer({
  inputRef, draft, attachments, sessionLock, settingsError, hasHistory, voiceControls, onStopVoice,
  onPreview, onUndo, onSubmit, onOpenProjectSwitcher, onOpenProjectConfig,
}: Props) {
  const {
    lang, workspacePath, session, isLoading, isActiveLoading, queue, blocked, setShowSettings,
  } = useAgentStore(useShallow((s) => ({
    lang: s.settings.lang ?? 'zh-CN',
    workspacePath: s.workspacePath,
    session: s.activeSessionId,
    isLoading: s.isLoading,
    isActiveLoading: s.isLoading && !!s.activeSessionId && s.loadingSessionId === s.activeSessionId,
    queue: s.activeSessionId ? s.queuedMessages[s.activeSessionId] : undefined,
    blocked: s.sessionMessagesLoading || s._restoringConversation,
    setShowSettings: s.setShowSettings,
  })));
  const t = getTranslation(lang);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { input, pendingImages, pendingFiles, mode } = draft;
  const userText = input.trim();
  const slash = parseSlashInput(userText);
  const local = Boolean(slash && isLocalSlashCommand(slash.name));
  const hasDraft = !!userText || pendingImages.length > 0 || pendingFiles.length > 0;
  const anotherRunning = isLoading && !isActiveLoading;
  const canSubmit = hasDraft && !attachments.busy && !blocked && (!anotherRunning || local);
  const queued = isActiveLoading && !local;
  const queueLabel = queue?.[0]?.paused ? t.addToPausedQueue : t.queueSendTitle;
  const placeholder = isActiveLoading
    ? queue?.[0]?.paused ? t.addToPausedQueue : t.queuePlaceholderHint
    : settingsError ? t.chatPlaceholderUnconfigured : t.chatPlaceholderConfigured;

  const submit = async () => {
    if (!canSubmit || attachments.isReading()) return;
    const state = useAgentStore.getState();
    if (settingsError && !local) {
      setShowSettings(true);
      return;
    }
    if (slash?.name.toLowerCase() === 'undo' && !state.isLoading) {
      const entry = state._pendingRestoreUndos.at(-1);
      if (entry) {
        onUndo({ entry, command: input });
        return;
      }
    }

    const owner = draft.claimSubmission();
    if (!owner) return;
    const { updateDraft: update, scope } = owner;
    const files = local ? [] : pendingFiles;
    const images = local || !pendingImages.length ? undefined : pendingImages.map(({ mediaType, data }) => ({ mediaType, data }));
    const metadata = files.length ? files.map(({ name, size }) => ({ name, size })) : undefined;
    const prompt = buildUserPromptWithFiles(userText, files);
    const display = userText || files.map((file) => file.name).join(', ') || '🖼️';
    const original = { mode, draft: input, images: local ? [] : pendingImages, files };
    const clear = () => update((s) => local ? { ...s, draft: '' } : { ...s, draft: '', files: [], images: [] });

    if (!local && state.isLoading) {
      if (!session || state.loadingSessionId !== session) return;
      if (!state.queueMessage(session, prompt, display, mode, images, metadata, original)) {
        const full = state.queuedMessages[session]?.length >= MAX_QUEUED_TURNS;
        toast.warning(full ? t.toastQueueFull.replace('{max}', String(MAX_QUEUED_TURNS))
          : t.toastQueueSizeLimit.replace('{max}', String(MAX_QUEUED_PAYLOAD_MIB)));
        return;
      }
      clear();
      return;
    }

    onStopVoice();
    clear();
    let consumed = false;
    try {
      const send = userText.startsWith('/') ? state.sendMessage : onSubmit;
      consumed = metadata ? await send(prompt, display, mode, images, metadata) : await send(prompt, display, mode, images);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
    if (!consumed) {
      update((s) => local && !s.draft ? { ...s, draft: input } : restoreRejectedDraft(s, original, scope));
    }
  };

  const submitRef = useRef(submit);
  useLayoutEffect(() => { submitRef.current = submit; });
  const submitInput = useCallback(() => { void submitRef.current(); }, []);

  const stop = () => {
    const current = useAgentStore.getState();
    if (!session || current.loadingSessionId !== session) return;
    onStopVoice();
    current.cancelMessage();
  };

  return (
    <div className="shrink-0 border-t border-line bg-base px-4 py-3">
      {settingsError && hasHistory && (
        <div className="mb-3 flex items-center justify-between gap-3 rounded-xl border border-warn-bg bg-warn-bg px-4 py-3 text-sm text-warn">
          <span>{settingsError}</span>
          <button type="button" onClick={() => setShowSettings(true)}
            className="shrink-0 rounded-lg border border-warn-bg px-3 py-1.5 text-xs font-medium hover:text-fg">
            {t.toSettings}
          </button>
        </div>
      )}
      <div onDragOver={attachments.onDragOver} onDrop={attachments.onDrop}>
        <div className="max-h-[30vh] overflow-y-auto overscroll-contain">
          {session && !!queue?.length && (
            <QueuedMessages
              session={session} entries={queue} t={t} reading={attachments.busy}
              running={isActiveLoading} blocked={blocked || anotherRunning}
              focusInput={() => inputRef.current?.focus()}
              onEdit={(entry) => {
                draft.takeQueued(entry);
                inputRef.current?.focus({ preventScroll: true });
              }}
            />
          )}
          <DraftAttachments draft={draft} attachments={attachments} t={t} fileInputRef={fileInputRef} onPreview={onPreview} />
        </div>
        <div className="chat-input-box relative flex flex-col rounded-2xl border border-line bg-raised px-3 pt-3 pb-2 transition-colors focus-within:border-accent-soft">
          <ChatInputTextarea
            inputRef={inputRef} workspace={workspacePath} scope={draft.scope} lang={lang}
            value={input} placeholder={placeholder} onValueChange={draft.setInput}
            onSubmit={submitInput} onPaste={attachments.onPaste}
          />
          <div className="flex items-center justify-between gap-1 pt-2">
            <div className="flex min-w-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              aria-label={t.attachFilesTitle}
              title={t.attachFilesTitle}
              className="p-1.5 rounded-lg text-fg-muted hover:text-fg hover:bg-hover transition-colors"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
              </svg>
            </button>
            {voiceControls}
            <ModeSelector
              mode={draft.mode}
              setMode={draft.setMode}
              isLoading={isActiveLoading}
              lang={lang}
              sessionLock={sessionLock}
            />
            {onOpenProjectSwitcher && (
              <button
                type="button"
                onClick={onOpenProjectSwitcher}
                title={t.switchProjectTip} aria-label={t.switchProjectTip}
                className="flex min-w-0 max-w-[160px] items-center gap-1 px-2 py-1 rounded-md text-xs font-medium text-fg-muted hover:text-fg hover:bg-hover transition-colors"
              >
                <svg className="w-3.5 h-3.5 flex-shrink-0" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 9.776c.112-.017.227-.026.344-.026h15.812c.117 0 .232.009.344.026m-16.5 0a2.25 2.25 0 00-1.883 2.542l.857 6a2.25 2.25 0 002.227 1.932H19.05a2.25 2.25 0 002.227-1.932l.857-6a2.25 2.25 0 00-1.883-2.542m-16.5 0V6A2.25 2.25 0 016 3.75h3.879a1.5 1.5 0 011.06.44l2.122 2.12a1.5 1.5 0 001.06.44H18A2.25 2.25 0 0120.25 9v.776" />
                </svg>
                <span className="truncate">{workspacePath ? pathBasename(workspacePath) : t.unselected}</span>
                <svg className="w-3 h-3 flex-shrink-0" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 9l6 6 6-6" />
                </svg>
              </button>
            )}
            {onOpenProjectConfig && (
              <button
                type="button"
                onClick={onOpenProjectConfig}
                disabled={!workspacePath}
                title={t.projectConfigTip} aria-label={t.projectConfigTip}
                className="flex-shrink-0 p-1.5 rounded-lg text-fg-muted hover:text-fg hover:bg-hover transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth="1.5" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 4v4m0 4v8m0-8a2 2 0 100-4 2 2 0 000 4zm6-4v12m0 0a2 2 0 100 4 2 2 0 000-4zm6-12v2m0 4v10m0-10a2 2 0 100-4 2 2 0 000 4z" />
                </svg>
              </button>
            )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {isActiveLoading && (
                <button type="button" title={t.stopActiveTurn} aria-label={t.stopActiveTurn} onClick={stop}
                  className="flex items-center gap-1.5 rounded-lg bg-danger-bg p-2 text-xs font-medium text-danger transition-colors hover:underline">
                  <svg aria-hidden className="h-3.5 w-3.5" fill="currentColor" viewBox="0 0 16 16">
                    <rect x="2" y="2" width="12" height="12" rx="2" />
                  </svg>
                  {!hasDraft && t.cancel}
                </button>
              )}
              {(!isActiveLoading || hasDraft) && (
                <button type="button" onClick={submitInput} disabled={!canSubmit}
                  aria-label={queued ? queueLabel : t.send}
                  title={anotherRunning && !local ? t.anotherSessionRunning : queued ? queueLabel : undefined}
                  className="flex items-center justify-center rounded-lg bg-fg p-1.5 text-on-fg transition-colors hover:opacity-90 disabled:cursor-not-allowed disabled:bg-raised disabled:text-fg-muted">
                  <svg aria-hidden className="h-[18px] w-[18px]" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                    <path d="M12 19V5m-7 7l7-7 7 7" />
                  </svg>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
