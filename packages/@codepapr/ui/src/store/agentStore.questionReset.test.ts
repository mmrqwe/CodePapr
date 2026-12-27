import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { waitForAllProjectStateSaves } from '../utils/projectStorage';
import { useAgentStore, type UIMessage } from './agentStore';
import { ProjectSaveBaseline } from './internals/projectSaveBaseline';
import { readRestoreHistory } from './internals/restoreHistory';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const get = useAgentStore.getState;
const set = useAgentStore.setState;
const rpc = vi.mocked(invoke);
const path = '/workspace/plan';
const session = { id: 'a', name: 'Review', model: 'm', provider: 'deepseek' as const, createdAt: 1, updatedAt: 1 };
const question: UIMessage = {
  id: 'plan', role: 'assistant', workMode: 'plan', timestamp: 1, content: '## Decision | Implement now?\n1. Approve',
  questionAnswered: true,
};
const answer: UIMessage = { id: 'reply', role: 'user', content: 'Chose "Approve"', workMode: 'agent', timestamp: 2 };

function open(messages: UIMessage[]) {
  set({
    ...useAgentStore.getInitialState(), _saveBaseline: new ProjectSaveBaseline(),
    workspacePath: path, activeSessionId: session.id, sessions: [session],
    messages, sessionMessages: { a: messages }, _sessionLru: ['a'],
  });
}

beforeEach(() => {
  rpc.mockReset().mockImplementation(async (cmd) => cmd === 'save_message_batch' ? { revision: 'saved' } : null);
  open([question, answer]);
});

afterEach(async () => { await waitForAllProjectStateSaves(); });

function persistedStack() {
  const save = rpc.mock.calls.find(([cmd]) => cmd === 'save_message_batch');
  const options = save?.[1] as { restoreHistory: { value: string } };
  return options.restoreHistory.value;
}

it('reopens the answered plan and restores its exact state even after reopening the project', async () => {
  const reset = await get().resetToMessage('reply');
  expect(reset).toMatchObject({ ok: true, reopenedQuestion: true, messagesRemoved: 1 });
  expect(get().messages[0].questionAnswered).toBeFalsy();
  expect(question.questionAnswered).toBe(true);
  const raw = persistedStack();
  const stack = readRestoreHistory(JSON.parse(raw), path, new Set(['a']));
  open(JSON.parse(JSON.stringify(get().messages)));
  set({ _pendingRestoreUndos: stack, _saveBaseline: new ProjectSaveBaseline(stack, raw) });
  expect(await get().undoConversationReset()).toEqual({ ok: true });
  expect(get().messages).toEqual([question, answer]);
});

it('keeps an earlier answered plan closed when resetting an unrelated turn', async () => {
  open([question, answer, { ...answer, id: 'next', content: 'new request' }]);
  expect(await get().resetToMessage('next')).toMatchObject({ ok: true, restoredInput: 'new request' });
  expect(get().messages).toEqual([question, answer]);
  expect(get()._pendingRestoreUndos[0].answeredQuestionId).toBeUndefined();
});

it('applies the same image filtering to old tool output in a persisted undo and in the restored history', async () => {
  const marker = 'FAKELEGACYIMAGEBASE64DATA';
  const image = { mediaType: 'image/png', data: marker, path: 'image.png' };
  const output = JSON.stringify({ __images: [image] });
  const tool = { id: 'read', name: 'read', arguments: {}, status: 'success' as const, output };
  open([answer, {
    id: 'result', role: 'assistant', content: 'Ready', timestamp: 3, images: [image],
    toolInvocations: [{ ...tool, contextContent: output, subagentToolInvocations: [tool] }],
  }]);
  expect(await get().resetToMessage('reply')).toMatchObject({ ok: true });
  const raw = persistedStack();
  expect(raw).toContain('image.png');
  expect(raw).not.toContain(marker);
  expect(await get().undoConversationReset()).toEqual({ ok: true });
  expect(get().messages[1].content).toBe('Ready');
  expect(JSON.stringify(get().messages)).not.toContain(marker);
});
