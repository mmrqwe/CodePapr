import {
  memo,
  useRef,
  useEffect,
  useLayoutEffect,
  useState,
  useCallback,
  useMemo,
} from 'react';
import {
  beginPlanAnswer,
  getSettingsError,
  useAgentStore,
} from '../store/agentStore';
import { GoalBanner } from './GoalBanner';
import { IS_LITE } from '../buildFlavor';
import type { IImageContent } from '@codepapr/types';
import { type WorkMode } from '../utils/agentPrompts';
import { getTranslation } from '../utils/i18n';
import { useTtsPlayer } from '../hooks/useTtsPlayer';
import { TtsPanel } from './TtsPanel';
import { useCharactersStore } from '../store/charactersStore';
import { maybeInsertActiveCharacterGreeting } from '../utils/characterGreeting';
import { resolveCharacterInteractionMode } from '../utils/characterTypes';
import { useShallow } from 'zustand/react/shallow';
import { toast } from '../store/toastStore';
import type { PlanFollowUpAction } from '../utils/planMode';
import { useChatSpeech } from './chat/useChatSpeech';
import { useChatPresentation } from './chat/useChatPresentation';
import { ChatUndoDialog, type UndoTarget } from './chat/ChatUndoDialog';
import { ChatNotices } from './chat/ChatNotices';
import { ImagePreviewDialog } from './chat/ImagePreviewDialog';
import { ChatResetDialog, type ChatNotice, type ChatResetTarget } from './chat/ChatResetDialog';
import { ChatWelcome } from './chat/ChatWelcome';
import { ChatHistory } from './chat/ChatHistory';
import { ChatComposer } from './chat/ChatComposer';
import { useSessionDraft } from './chat/useSessionDraft';
import { useComposerAttachments } from './chat/useComposerAttachments';

interface ChatPanelProps {
  onOpenWorkspacePath?: (path: string) => void;
  onOpenProjectSwitcher?: () => void;
  onOpenProjectConfig?: () => void;
}
export const ChatPanel = memo(function ChatPanel({ onOpenWorkspacePath, onOpenProjectSwitcher, onOpenProjectConfig }: ChatPanelProps) {
  const {
    messages,
    isLoading,
    loadingSessionId,
    sendMessage,
    activeSessionId,
    settings,
    setShowSettings,
    workspacePath,
    refreshProjectDiagnostics,
    _taskChecklists,
    messageCheckpoints,
    gitReady,
    gitReadyError,
    sessionMessagesLoading,
    restoringConversation,
    messageLoadFailedSessions,
  } = useAgentStore(
    useShallow((state) => ({
      messages: state.messages,
      isLoading: state.isLoading,
      loadingSessionId: state.loadingSessionId,
      sendMessage: state.sendMessage,
      activeSessionId: state.activeSessionId,
      settings: state.settings,
      setShowSettings: state.setShowSettings,
      workspacePath: state.workspacePath,
      refreshProjectDiagnostics: state.refreshProjectDiagnostics,
      _taskChecklists: state._taskChecklists,
      messageCheckpoints: state._messageCheckpoints,
      gitReady: state._gitReady,
      gitReadyError: state._gitReadyError,
      sessionMessagesLoading: state.sessionMessagesLoading,
      restoringConversation: state._restoringConversation,
      messageLoadFailedSessions: state._messageLoadFailedSessions,
    }))
  );
  // 输入框状态（模式/草稿/附件）按会话存取：切换会话自动换到对应会话的状态，
  // 互不串扰；组件卸载（如切到代码预览 tab）也不丢失。
  // 尚无活动会话时，临时草稿随第一次新建、添加附件或发送转入该会话。
  const t = getTranslation(settings.lang);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const draft = useSessionDraft(workspacePath, activeSessionId);
  const { mode, setMode } = draft;
  const attachments = useComposerAttachments(draft, t);

  const [previewImage, setPreviewImage] = useState<string | null>(null);
  const onPreviewImage = useCallback((src: string) => setPreviewImage(src), []);

  const sessionLock = useMemo<'app' | 'coding' | null>(() => {
    // 会话锁只取决于第一条可见用户消息：find 短路即可，无需全量 filter
    // （流式合批时本 memo 每帧重算，长会话下 filter 是纯浪费）。
    const firstUserMessage = messages.find(
      (m) => m.role === 'user' && !m.synthetic && !m.hidden
    );
    if (!firstUserMessage) return null;
    return firstUserMessage.workMode === 'app' ? 'app' : 'coding';
  }, [messages]);

  useEffect(() => {
    // 仅强制会话级模式约束；空会话的默认模式由 _sessionInputState 兜底，
    // 不在此重置，否则会覆盖用户为该会话记住的模式。
    if (sessionLock === 'app') {
      setMode('app');
    } else if (sessionLock === 'coding') {
      setMode((current) => (current === 'app' ? 'agent' : current));
    }
  }, [sessionLock, setMode]);

  useEffect(() => {
    useAgentStore.setState({ _currentMode: mode });
  }, [mode]);

  const [undoTarget, setUndoTarget] = useState<UndoTarget | null>(null);
  const [resetTarget, setResetTarget] = useState<ChatResetTarget | null>(null);
  const [resetBanner, setResetBanner] = useState<ChatNotice | null>(null);
  const shouldStickToBottomRef = useRef(true);

  useLayoutEffect(() => {
    setPreviewImage(null);
    setResetTarget(null);
    setUndoTarget(null);
    setResetBanner(null);
  }, [draft.scope]);

  // isLoading 是全局「任一会话在执行」（单执行模型）；isActiveLoading 才是
  // 当前查看会话自身的执行状态，输入框/按钮等 UI 一律按它对齐。
  const isActiveLoading = isLoading && loadingSessionId !== null && loadingSessionId === activeSessionId;
  // N16：当前会话历史加载失败的可见提示（此前无任何 UI 消费者，空白会话无提示）。
  const sessionMessagesLoadFailed =
    activeSessionId !== null && messageLoadFailedSessions[activeSessionId] === true;

  const settingsError = getSettingsError(settings);
  const isConfigured = !settingsError;
  const presentation = useChatPresentation(messages);
  const { visibleMessages, streamingMessage } = presentation;
  const activeCharacter = useCharactersStore((s) =>
    s.characters.find((c) => c.id === s.activeCharacterId) ?? null
  );
  const charactersEnabled = settings.experimentalCharacters;
  const voiceUiEnabled = settings.experimentalVoice;
  const interaction = activeCharacter ? resolveCharacterInteractionMode(activeCharacter) : 'persona';
  const player = useTtsPlayer(
    voiceUiEnabled && charactersEnabled,
    activeCharacter?.voice,
    interaction,
  );
  useEffect(() => {
    maybeInsertActiveCharacterGreeting();
  }, [activeCharacter?.id, activeCharacter?.firstMessage, activeCharacter?.selectedGreetingIndex, activeSessionId, sessionMessagesLoading, messages.length, charactersEnabled]);

  const showCharacterAvatar = Boolean(
    charactersEnabled && activeCharacter && (activeCharacter.showAvatar ?? true)
  );
  const characterAvatar = showCharacterAvatar
    ? (activeCharacter?.avatarDataUrl ?? null)
    : null;
  const characterName = showCharacterAvatar ? activeCharacter?.name : undefined;

  const hasVoice = voiceUiEnabled && charactersEnabled && Boolean(activeCharacter?.voice?.referenceSamplePath);
  useChatSpeech({
    scope: JSON.stringify([workspacePath, activeSessionId, activeCharacter?.id]),
    enabled: hasVoice && Boolean(activeCharacter?.voice?.enabled),
    messages: visibleMessages,
    streaming: streamingMessage,
    player,
  });

  const submitMessage = useCallback(async (
    taskText: string,
    displayText: string = taskText,
    nextMode: WorkMode = 'agent',
    images?: IImageContent[],
    attachedFiles?: { name: string; size: number }[]
  ): Promise<boolean> => {
    if (!IS_LITE && workspacePath && nextMode !== 'ask') {
      refreshProjectDiagnostics().catch(() => {});
    }

    shouldStickToBottomRef.current = true;
    if (attachedFiles && attachedFiles.length > 0) {
      return await sendMessage(taskText, displayText, nextMode, images, attachedFiles);
    }
    return await sendMessage(taskText, displayText, nextMode, images);
  }, [
    refreshProjectDiagnostics,
    sendMessage,
    workspacePath,
  ]);

  const handlePlanAction = useCallback(async (action: PlanFollowUpAction) => {
    const state = useAgentStore.getState();
    if (state.isLoading || state.sessionMessagesLoading || state._restoringConversation
      || !activeSessionId || state.activeSessionId !== activeSessionId || state.workspacePath !== workspacePath) return;
    if (!isConfigured) {
      state.setShowSettings(true);
      return;
    }
    const undo = action.sourceMessageId ? beginPlanAnswer(activeSessionId, action.sourceMessageId) : undefined;
    if (action.sourceMessageId && !undo) return;
    const previous = state._sessionInputState[activeSessionId]?.mode ?? 'agent';
    setMode(action.mode);
    try {
      if (await submitMessage(action.prompt, action.label, action.mode)) return;
      const current = useAgentStore.getState();
      if (current.activeSessionId === activeSessionId && current.workspacePath === workspacePath) {
        const lang = current.settings.lang;
        toast.warning(lang === 'en' ? 'The answer was not sent. Please try again.'
          : lang === 'zh-TW' ? '回答未送出，請重試。' : '回答未发送，请重试。');
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
    undo?.();
    setMode((mode) => mode === action.mode ? previous : mode);
  }, [activeSessionId, isConfigured, setMode, submitMessage, workspacePath]);

  return (
    <div className="relative flex flex-col h-full">
      <ChatNotices
        key={draft.scope} lang={settings.lang ?? 'zh-CN'}
        historyFailed={sessionMessagesLoadFailed && !isActiveLoading}
        notice={resetBanner} setNotice={setResetBanner} onUndo={setUndoTarget}
      />
      <GoalBanner />
      {!sessionMessagesLoading && visibleMessages.length === 0 && !sessionMessagesLoadFailed ? (
        <ChatWelcome
          lang={settings.lang ?? 'zh-CN'} inputRef={inputRef} draft={draft}
          configured={isConfigured} blocked={restoringConversation || isActiveLoading}
          roleplayName={charactersEnabled && interaction === 'roleplay' ? activeCharacter?.name : undefined}
          onConfigure={() => setShowSettings(true)} onProjects={onOpenProjectSwitcher}
        />
      ) : (
        <ChatHistory
          key={JSON.stringify([workspacePath, activeSessionId])}
          presentation={presentation}
          follow={shouldStickToBottomRef}
          batch={Math.max(1, settings.chatRenderBatchRounds || 6)}
          sessionMessagesLoading={sessionMessagesLoading}
          t={t}
          lang={settings.lang ?? 'zh-CN'}
          isLoading={isLoading}
          onPlanAction={handlePlanAction}
          onOpenWorkspacePath={onOpenWorkspacePath}
          onPreviewImage={onPreviewImage}
          workspacePath={workspacePath}
          characterAvatar={characterAvatar}
          characterName={characterName}
          showCharacterAvatar={showCharacterAvatar}
          messageCheckpoints={messageCheckpoints}
          gitReady={gitReady}
          onTtsReplay={player.replayText}
          ttsReplayEnabled={hasVoice && player.serverStatus === 'running'}
          onRequestReset={setResetTarget}
          resetDisabled={attachments.busy || restoringConversation || sessionMessagesLoadFailed || (!gitReady && !gitReadyError)}
          activeSessionId={activeSessionId}
          taskChecklists={_taskChecklists}
          isActiveLoading={isActiveLoading}
        />
      )}

      {resetTarget && activeSessionId && (
        <ChatResetDialog
          key={`reset:${draft.scope}`} target={resetTarget} draft={draft}
          workspacePath={workspacePath} sessionId={activeSessionId} lang={settings.lang ?? 'zh-CN'}
          disabled={isLoading || sessionMessagesLoading || sessionMessagesLoadFailed ||
            restoringConversation || attachments.busy}
          onClose={(notice) => {
            setResetTarget(null);
            if (notice) setResetBanner(notice);
          }}
        />
      )}

      {undoTarget && (
        <ChatUndoDialog
          key={`undo:${draft.scope}`} target={undoTarget} draft={draft} lang={settings.lang ?? 'zh-CN'}
          disabled={isLoading || sessionMessagesLoading || restoringConversation || attachments.busy}
          onClose={(notice) => {
            setUndoTarget(null);
            if (notice) setResetBanner(notice);
          }}
        />
      )}

      <ChatComposer
        inputRef={inputRef} draft={draft} attachments={attachments} sessionLock={sessionLock}
        settingsError={settingsError} hasHistory={visibleMessages.length > 0}
        onPreview={onPreviewImage} onUndo={setUndoTarget} onStopVoice={player.stop}
        onSubmit={submitMessage} onOpenProjectSwitcher={onOpenProjectSwitcher}
        onOpenProjectConfig={onOpenProjectConfig}
        voiceControls={voiceUiEnabled && (
          <TtsPanel
            key={charactersEnabled ? activeCharacter?.id : 'disabled'}
            character={activeCharacter} charactersEnabled={charactersEnabled}
            player={player} t={t}
          />
        )}
      />

      {previewImage && (
        <ImagePreviewDialog src={previewImage} lang={settings.lang ?? 'zh-CN'} onClose={() => setPreviewImage(null)} />
      )}
    </div>
  );
});
