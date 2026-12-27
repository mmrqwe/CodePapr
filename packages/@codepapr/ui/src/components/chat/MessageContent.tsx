import { memo } from 'react';
import { MarkdownRenderer } from '../MarkdownRenderer';
import {
  getStreamingPreviewContent,
  MAX_STREAMING_MESSAGE_CHARS,
  type Lang,
} from './utils';

export const MessageContent = memo(function MessageContent({
  content,
  lang,
  onOpenWorkspacePath,
  isStreaming,
}: {
  content: string;
  lang: Lang;
  onOpenWorkspacePath?: (path: string) => void;
  isStreaming?: boolean;
}) {
  if (isStreaming) {
    const visibleContent = getStreamingPreviewContent(content, MAX_STREAMING_MESSAGE_CHARS);

    return (
      <p className="text-sm leading-relaxed whitespace-pre-wrap break-words text-fg">
        {visibleContent}
      </p>
    );
  }

  return (
    <MarkdownRenderer
      content={content}
      lang={lang}
      onOpenWorkspacePath={onOpenWorkspacePath}
    />
  );
});
