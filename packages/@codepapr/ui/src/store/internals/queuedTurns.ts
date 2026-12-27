import { createId } from '../../utils/createId';
import { toast } from '../toastStore';
import { isTurnInFlight, waitForTurnCompletion } from './sendMessage';
import { MAX_QUEUED_PAYLOAD_MIB, MAX_QUEUED_TURNS, type AgentActions, type AgentState, type QueuedTurnMessage, type StoreGet, type StoreSet } from './types';

type Actions = Pick<AgentActions, 'queueMessage' | 'removeQueuedMessage' | 'clearQueuedMessages' | 'setQueuePaused'>;
type Subscribe = (listener: (state: AgentState, previous: AgentState) => void) => () => void;
type Dispatch = { revision: number; next?: QueuedTurnMessage };

// The prompt already includes text files. Count UTF-16 code units and ASCII
// base64 once without materializing another copy of any attachment.
function payloadBytes({ taskText, images }: Pick<QueuedTurnMessage, 'taskText' | 'images'>) {
  return taskText.length * 2 + (images?.reduce((sum, image) => sum + image.data.length, 0) ?? 0);
}

/** Each session owns its queue. A rejected preflight can announce a turn end
 *  before returning false, so defer that edge until the result is known. */
export function createQueuedTurnActions(
  get: StoreGet, set: StoreSet, subscribe: Subscribe, workspaceRevision: () => number,
): Actions {
  const sending = new Map<string, Dispatch>();
  let selectedWhileBusy: QueuedTurnMessage | undefined;

  const replace = (session: string, list: QueuedTurnMessage[]) => {
    const queuedMessages = { ...get().queuedMessages };
    if (list.length) queuedMessages[session] = list;
    else delete queuedMessages[session];
    set({ queuedMessages });
  };

  async function drain(head: QueuedTurnMessage) {
    const id = head.sessionId;
    const revision = workspaceRevision();
    await waitForTurnCompletion();
    const state = get();
    if (revision !== workspaceRevision() || state.activeSessionId !== id || state._restoringConversation ||
      state.sessionMessagesLoading || state._messageLoadFailedSessions[id] || state.isLoading ||
      isTurnInFlight() || state.queuedMessages[id]?.[0] !== head || head.paused) return;

    const previous = sending.get(id);
    if (previous?.revision === revision) {
      previous.next = head;
      return;
    }
    const attempt: Dispatch = { revision };
    sending.set(id, attempt);
    replace(id, state.queuedMessages[id].slice(1));

    let consumed = false;
    try {
      consumed = await state.sendMessage(head.taskText, head.displayText, head.mode, head.images, head.attachedFiles);
    } catch (error) {
      if (sending.get(id) === attempt && revision === workspaceRevision() && get().activeSessionId === id) {
        toast.error(error instanceof Error ? error.message : String(error));
      }
    }
    if (sending.get(id) !== attempt) return;
    sending.delete(id);
    if (revision !== workspaceRevision() || !get().sessions.some((session) => session.id === id)) return;
    if (!consumed) {
      const remaining = get().queuedMessages[id] ?? [];
      replace(id, [head, ...remaining].map((task) => ({ ...task, paused: true })));
    } else if (attempt.next) {
      void drain(attempt.next);
    }
  }

  subscribe((state, previous) => {
    if (state.sessions !== previous.sessions) {
      for (const [id, dispatch] of sending) {
        if (dispatch.revision !== workspaceRevision() || !state.sessions.some((session) => session.id === id)) {
          sending.delete(id);
        }
      }
    }
    const id = state.activeSessionId;
    const head = id ? state.queuedMessages[id]?.[0] : undefined;
    // Switching back while another session runs should behave like switching
    // back when idle. Only resume the exact item selected, never a replacement.
    if (head !== selectedWhileBusy) selectedWhileBusy = undefined;
    const selected = id !== previous.activeSessionId || (previous.sessionMessagesLoading && !state.sessionMessagesLoading);
    if (!head || head.paused || state.sessionMessagesLoading || state._restoringConversation) return;
    if (state.isLoading) {
      if (selected) selectedWhileBusy = head;
      return;
    }
    const ended = previous.isLoading && (previous.loadingSessionId === id || selectedWhileBusy === head);
    selectedWhileBusy = undefined;
    if (ended || selected) void drain(head);
  });

  return {
    queueMessage(sessionId, taskText, displayText, mode, images, attachedFiles, original) {
      const current = get().queuedMessages[sessionId] ?? [];
      if (current.length >= MAX_QUEUED_TURNS) return false;
      let bytes = payloadBytes({ taskText, images });
      for (const list of Object.values(get().queuedMessages)) {
        for (const queued of list) bytes += payloadBytes(queued);
      }
      if (bytes > MAX_QUEUED_PAYLOAD_MIB * 1024 * 1024) return false;
      replace(sessionId, [...current, {
        id: createId(), sessionId, taskText, displayText, mode, images, attachedFiles,
        original, paused: current[0]?.paused, createdAt: Date.now(),
      }]);
      return true;
    },
    removeQueuedMessage(queuedId) {
      for (const [id, tasks] of Object.entries(get().queuedMessages)) {
        if (tasks.some((task) => task.id === queuedId)) {
          replace(id, tasks.filter((task) => task.id !== queuedId));
          return;
        }
      }
    },
    clearQueuedMessages(id) {
      sending.delete(id);
      if (get().queuedMessages[id]) replace(id, []);
    },
    setQueuePaused(id, paused) {
      const tasks = get().queuedMessages[id];
      if (!tasks?.length) return;
      if (Boolean(tasks[0].paused) !== paused) replace(id, tasks.map((task) => ({ ...task, paused })));
      const first = get().queuedMessages[id]?.[0];
      if (!paused && first && !get().isLoading) void drain(first);
    },
  };
}
