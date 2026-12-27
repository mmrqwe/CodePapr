import { memo, useMemo, useSyncExternalStore } from 'react';
import {
  getSubagentProgressSnapshot,
  getSubagentRunsForSession,
  subscribeSubagentProgress,
  toggleSubagentCollapse,
} from '../../utils/subagentProgress';
import { ConversationRoundsIndicator } from '../ConversationRoundsIndicator';
import { MessageList, type MessageListProps } from './MessageList';
import { useChatViewport, type ViewportOptions } from './useChatViewport';

type ChatHistoryProps = ViewportOptions & Omit<MessageListProps,
  | 'effectiveRoundWindow' | 'totalRounds' | 'visibleMessagesCount'
  | 'topSpacerHeight' | 'bottomSpacerHeight' | 'subagentRuns' | 'renderedMessages'
  | 'processGroupsBySummaryId' | 'latestPlanAssistantMessageId' | 'tailMessageId'
  | 'hasStreamingMessage' | 'onSlideWindow' | 'onToggleSubagentCollapse'
>;

export const ChatHistory = memo(function ChatHistory({ batch, follow, presentation, ...props }: ChatHistoryProps) {
  const { activeSessionId, sessionMessagesLoading, isActiveLoading } = props;
  const progress = useSyncExternalStore(subscribeSubagentProgress, getSubagentProgressSnapshot);
  const subagentRuns = useMemo(() => getSubagentRunsForSession(activeSessionId, progress), [activeSessionId, progress]);
  const scroll = useChatViewport({ batch, follow, presentation, sessionMessagesLoading, isActiveLoading });
  const { view } = scroll;
  const { visibleMessages, renderMessages, roundStarts } = presentation;

  return (
    <div className="relative flex-1 min-h-0">
      <div
        ref={scroll.container} data-chat-scroll="true"
        onScroll={scroll.onScroll}
        onWheel={scroll.onIntent}
        onPointerDown={scroll.onIntent}
        onTouchStart={scroll.onIntent}
        onKeyDown={scroll.onIntent}
        className="h-full overflow-y-auto overscroll-contain scrollbar-thin scrollbar-stable px-4 py-4"
        style={{ overflowAnchor: 'none' }}
      >
        <div ref={scroll.content}>
          <MessageList
            {...props}
            effectiveRoundWindow={view.range}
            totalRounds={roundStarts.length}
            visibleMessagesCount={visibleMessages.length}
            topSpacerHeight={view.topSpacerHeight}
            bottomSpacerHeight={view.bottomSpacerHeight}
            subagentRuns={subagentRuns}
            renderedMessages={view.renderedMessages}
            processGroupsBySummaryId={presentation.processGroupsBySummaryId}
            latestPlanAssistantMessageId={presentation.latestPlanAssistantMessageId}
            tailMessageId={visibleMessages.at(-1)?.id ?? null}
            hasStreamingMessage={Boolean(presentation.streamingMessage)}
            onSlideWindow={scroll.slide}
            onToggleSubagentCollapse={toggleSubagentCollapse}
          />
        </div>
      </div>
      <ConversationRoundsIndicator
        messages={renderMessages}
        roundStarts={roundStarts}
        onScrollToMessage={scroll.jump}
        currentRoundIndex={scroll.current}
      />
      {scroll.detached && visibleMessages.length > 0 && (
        <button
          type="button" data-chat-latest onClick={scroll.goToLatest}
          className="absolute bottom-3 left-1/2 -translate-x-1/2 flex items-center gap-1.5 rounded-full border border-line-strong bg-raised px-3 py-1.5 text-xs text-fg shadow-md hover:bg-hover"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5">
            <path d="M8 2v11m-5-5 5 5 5-5" />
          </svg>
          {props.t.chatLatest}
        </button>
      )}
    </div>
  );
});
