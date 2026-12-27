import { useEffect, useLayoutEffect, useRef } from 'react';
import type { UseTtsPlayerReturn } from '../../hooks/useTtsPlayer';
import type { UIMessage } from '../../store/agentStore';

interface SpeechOptions {
  scope: string;
  enabled: boolean;
  messages: UIMessage[];
  streaming?: UIMessage;
  player: Pick<UseTtsPlayerReturn, 'feedStream' | 'serverStatus' | 'isPlaying' | 'stop'>;
}

/** Only finish a message we actually saw streaming in this session. A restore,
 *  character change or an error can replace the tail with unrelated history. */
export function useChatSpeech({ scope, enabled, messages, streaming, player }: SpeechOptions) {
  const { feedStream, serverStatus, isPlaying, stop } = player;
  const running = serverStatus === 'running';
  const ready = enabled && running;
  const previous = useRef({ scope, ready });
  const active = useRef<UIMessage | undefined>(undefined);

  // Manual replay works without auto-read. Clear its queue in the same commit
  // that changes the voice, before the next batch can use the new settings.
  useLayoutEffect(() => {
    const last = previous.current;
    previous.current = { scope, ready };
    const changed = last.scope !== scope;
    if ((last.ready && (changed || !ready)) || (isPlaying && (changed || !running))) {
      active.current = undefined;
      stop();
    }
  }, [scope, running, ready, isPlaying, stop]);

  useEffect(() => {
    if (!ready) return;
    const before = active.current;
    const next = streaming?.synthetic ? undefined : streaming;
    active.current = next;
    if (before && before.id !== next?.id) {
      const finished = messages.find((message) => message.id === before.id);
      if (finished?.role === 'assistant' && !finished.synthetic && !finished.isStreaming && finished.content) {
        feedStream(finished.content, true, JSON.stringify([scope, finished.id]));
      }
    }

    if (next?.content && (next.id !== before?.id || next.content !== before?.content)) {
      feedStream(next.content, false, JSON.stringify([scope, next.id]));
    }
  }, [scope, ready, messages, streaming, feedStream]);
}
