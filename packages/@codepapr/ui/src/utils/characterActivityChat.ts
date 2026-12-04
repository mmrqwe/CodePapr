import { useAgentStore } from '../store/agentStore';
import type { CharacterActivityChatTarget } from '../store/characterActivityState';
import { touchSession } from '../store/internals/persistence';
import { saveCurrentProjectState } from '../store/internals/projectSnapshot';
import type { AgentState, UIMessage } from '../store/internals/types';

export function activeActivityChat(state = useAgentStore.getState()) {
  const { activeSessionId: sessionId, workspacePath } = state;
  if (!state.settings.experimentalCharacters || !workspacePath || !sessionId || state.sessionMessagesLoading
    || state._messageLoadFailedSessions[sessionId] || !state.sessionMessages[sessionId]
    || (state.isLoading && state.loadingSessionId === sessionId)) return undefined;
  const session = state.sessions.find((entry) => entry.id === sessionId);
  if (!session?.activeCharacterId) return undefined;
  return { characterId: session.activeCharacterId, target: { workspacePath, sessionId, createdAt: session.createdAt } };
}

export function sameActivityChat(a: CharacterActivityChatTarget, b: CharacterActivityChatTarget): boolean {
  return a.sessionId === b.sessionId && a.workspacePath === b.workspacePath && a.createdAt === b.createdAt;
}

export async function postActivityMessage(
  target: CharacterActivityChatTarget, role: { id: string; name: string }, runId: string, text: string,
): Promise<boolean> {
  const id = `character-activity:${runId}`;
  const name = role.name.trim().replace(/\s+/g, ' ').replace(/[\\`*_{}[\]()#+\-.!<>|]/g, '\\$&');
  const message: UIMessage = { id, role: 'assistant', content: name ? `**${name}**\n\n${text}` : text, timestamp: Date.now() };
  let snapshot: AgentState | undefined;
  useAgentStore.setState((state) => {
    const active = activeActivityChat(state);
    if (!active || active.characterId !== role.id || !sameActivityChat(active.target, target)) return state;
    const current = state.sessionMessages[target.sessionId];
    if (current.some((entry) => entry.id === id)) {
      snapshot = state;
      return state;
    }
    const messages = [...current, message];
    snapshot = {
      ...state,
      messages,
      sessionMessages: { ...state.sessionMessages, [target.sessionId]: messages },
      sessions: touchSession(state.sessions, target.sessionId, message.timestamp),
    };
    return snapshot;
  });
  if (!snapshot) return false;
  return Boolean(await saveCurrentProjectState(snapshot, { acknowledgeSessionId: target.sessionId }));
}
