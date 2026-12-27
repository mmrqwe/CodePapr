// Native-only acceptance checks. Settings and keys live in the test's
// isolated profile. Both configured providers terminate at the same stub.
window.nativeSmoke.checkAppPermissions = async () => {
  const { invoke } = window.__TAURI_INTERNALS__;
  const read = () => invoke('papr_get_app_settings');
  const save = (expected, desired) => invoke('papr_set_app_settings', { settings: { expected, desired } });
  const original = await read();
  const after = { ...original, appOverrides: { 'test::first': { local: 'none', network: false } } };
  const conflicting = { ...original, appOverrides: { 'test::second': { local: 'read', network: false } } };
  if (await save(original, after) != null || await save(original, after) != null) {
    throw new Error('Replaying a confirmed permissions edit failed');
  }
  const latest = await save(original, conflicting);
  if (!latest?.appOverrides['test::first'] || (await read()).appOverrides['test::second']) {
    throw new Error('Stale permission edit was not rejected');
  }
  if (await save(after, original) != null) throw new Error('Failed to restore the initial grants');
};

window.nativeSmoke.stageResponses = async () => {
  const { invoke } = window.__TAURI_INTERNALS__;
  const { settingsJson, revision } = await invoke('load_app_settings');
  const settings = JSON.parse(settingsJson);
  settings.modelProfiles.push({
    id: 'native-responses', name: 'Local Responses Fixture', apiMode: 'custom', apiFormat: 'response',
    model: 'gpt-6.3-astra', apiKey: 'fixture-responses', baseURL: window.nativeSmoke.url,
    maxTokens: 4096, thinkingEnabled: true, thinkingEffort: 'medium', thinkingPayload: 'both',
  });
  settings.primaryProfileId = 'native-responses';
  await invoke('save_app_settings', { settingsJson: JSON.stringify(settings), expectedRevision: revision });
};

window.nativeSmoke.checkResponses = async (workspacePath, waitFor, submit) => {
  const { invoke } = window.__TAURI_INTERNALS__;
  const follow = window.nativeSmoke.phase === 'responses-followup';
  const before = 'Native response one 🚀';
  const answer = follow ? 'Native response two 中文' : before;
  if (follow) await waitFor('restored Responses answer', () => document.body.innerText.includes(before));
  await submit(follow ? 'second-requests-229' : 'first-requests-838');
  await waitFor('Responses stream', () => document.body.innerText.includes(answer));
  await waitFor('Responses history persisted', async () => {
    const sessions = JSON.parse((await invoke('load_sessions', { workspacePath })).sessionsJson);
    if (sessions.length !== 1) return false;
    const result = await invoke('load_session_messages', { workspacePath, sessionId: sessions[0].id });
    return result.messagesJson.includes(before) && result.messagesJson.includes(answer);
  });
  await window.nativeSmoke.checkQuitReceipt(waitFor, 'en', false);
};
