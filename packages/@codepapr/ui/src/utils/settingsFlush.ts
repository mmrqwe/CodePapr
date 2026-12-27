import { emit, listen } from '@tauri-apps/api/event';
import { flushAppSettingsSaves, queueAppSettingsSave } from './appSettingsStorage';
import { flushSettingsFormSaves } from './settingsFormStorage';
import { flushRecentWorkspaceSaves } from './recentWorkspaceStorage';
import { flushPendingConversationState, useAgentStore } from '../store/agentStore';
import { isTurnAwaitingHistory } from '../store/internals/sendMessage';
import { flushCharactersState } from '../store/charactersStore';
import { flushCharacterActivity } from '../store/characterActivityStore';
import { waitForAllProjectStateSaves } from './projectStorage';
import { hasUnsentInput } from '../components/chat/unsentInput';
import { hasUnsavedDrafts } from '../hooks/useUnsavedDraft';

let registered = false;

async function saveLatestSettings(): Promise<void> {
  await flushSettingsFormSaves();
  // The store queues every change. Writing an untouched snapshot on quit could
  // overwrite a newer profile saved by another window or the CLI.
  if (await flushAppSettingsSaves()) return;
  const state = useAgentStore.getState();
  if (state.settingsLoaded && state._settingsPersistable) {
    await queueAppSettingsSave(state.settings);
  }
}

async function flushConversationBeforeExit() {
  if (useAgentStore.getState()._restoringConversation) {
    // Restore updates the files first and may not have queued its archive
    // write yet. Leave time for the native five-second quit deadline.
    await new Promise<void>((resolve, reject) => {
      const unsubscribe = useAgentStore.subscribe(state => {
        if (state._restoringConversation) return;
        clearTimeout(timeout);
        unsubscribe();
        resolve();
      });
      const timeout = setTimeout(() => {
        unsubscribe();
        reject(new Error('Conversation restore is still running'));
      }, 3500);
    });
  }
  await flushPendingConversationState();
}

async function flushBeforeExit(request: number): Promise<void> {
  // Pause before the first await. A turn can finish and otherwise submit a
  // follow-up while the native confirmation is still open. Zero is a probe.
  if (Number.isSafeInteger(request) && request > 0) {
    const { queuedMessages, setQueuePaused } = useAgentStore.getState();
    for (const [id, queue] of Object.entries(queuedMessages)) {
      if (queue.length && !queue[0].paused) setQueuePaused(id, true);
    }
  }
  // One rejected save must not skip other queues or acknowledge them early.
  const results = await Promise.allSettled([
    saveLatestSettings(),
    flushRecentWorkspaceSaves(),
    flushCharactersState(),
    flushCharacterActivity(),
    flushConversationBeforeExit(),
  ]);
  for (const result of results) {
    if (result.status === 'rejected') console.warn('[CodePapr] 退出前保存失败', result.reason);
  }
  await waitForAllProjectStateSaves();
  const { workspacePath, _saveBaseline: baseline } = useAgentStore.getState();
  if (workspacePath && baseline.hasMetadataErrors) {
    await baseline.retryMetadata(workspacePath);
    await waitForAllProjectStateSaves();
  }
  const state = useAgentStore.getState();
  // A failed save takes precedence so the user can retry. A successful retry
  // checks the in-memory input again. No draft content crosses the event bus.
  const saved = results.every((r) => r.status === 'fulfilled') &&
    !state._restoringConversation && !state._saveBaseline.writes.errors.getState().size &&
    !state._saveBaseline.hasMetadataErrors;
  const unsent = saved && (hasUnsentInput(state) || isTurnAwaitingHistory() || hasUnsavedDrafts());
  await emit('codepapr:flush-complete', {
    request,
    lang: state.settings.lang ?? 'zh-CN',
    ok: saved && !unsent,
    ...(unsent && { unsent: true }),
  });
}

export function registerSettingsFlushListener(): void {
  if (registered) return;
  registered = true;
  void listen<number>('codepapr:flush-settings', ({ payload }) => {
    void flushBeforeExit(payload).catch((error) => console.warn('[CodePapr] 退出前保存失败', error));
  }).catch(() => {
    registered = false;
  });
}
