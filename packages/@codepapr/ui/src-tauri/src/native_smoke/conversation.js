// Real WebView2, Rust IPC, private host, temporary SQLite and shadow Git.
// Each phase runs in a new desktop process. No application store is patched.
// Request 0 is reserved for this probe. A real close starts at request 1.
window.nativeSmoke.checkQuitReceipt = async (waitFor, expectedLang, unsent) => {
  const { invoke, transformCallback } = window.__TAURI_INTERNALS__;
  const event = 'codepapr:flush-complete';
  let receipt;
  const eventId = await invoke('plugin:event|listen', {
    event, target: { kind: 'Any' },
    handler: transformCallback(({ payload }) => {
      if (payload.request === 0) receipt = payload;
    }),
  });
  try {
    await invoke('plugin:event|emit', { event: 'codepapr:flush-settings', payload: 0 });
    await waitFor('draft protection receipt', () => receipt);
    if (receipt.ok !== !unsent || (receipt.unsent === true) !== unsent || receipt.lang !== expectedLang ||
        Object.keys(receipt).length !== (unsent ? 4 : 3)) {
      throw new Error('Unexpected quit receipt. ok=' + receipt.ok + ', unsent=' + receipt.unsent);
    }
  } finally {
    window.__TAURI_EVENT_PLUGIN_INTERNALS__.unregisterListener(event, eventId);
    await invoke('plugin:event|unlisten', { event, eventId });
  }
};

window.nativeSmoke.checkConversation = async (workspacePath, waitFor) => {
  const { phase } = window.nativeSmoke;
  const { invoke } = window.__TAURI_INTERNALS__;
  const file = { workspacePath, relativePath: '自动刷新.txt' };
  const edit = 'later disk edit · 保留 🚀';
  const input = () => Array.from(document.querySelectorAll('textarea')).at(-1);
  const send = () => document.querySelector('button[aria-label="Send"]');
  const button = (text, container = document) => Array.from(container.querySelectorAll('button'))
    .find((element) => !element.disabled && element.textContent.trim() === text);
  const dialog = () => document.querySelector('[role="dialog"][aria-modal="true"]');
  const question = 'native-question-764';
  const answered = () => document.body.innerText.includes(question) &&
    document.body.innerText.includes('native-answer-914 中文 🚀');
  const stack = async () => JSON.parse(await invoke('load_project_meta', {
    workspacePath, key: 'pending_restore_undos',
  }) || '[]');
  const checkDisk = async (expected) => {
    const { content } = await invoke('read_text_file', file);
    if (content !== expected) throw new Error('Unexpected disk content after ' + phase + ': ' + content);
  };
  const editDraft = (text) => {
    const composer = input();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(composer, text);
    composer.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const submit = async (text) => {
    editDraft(text);
    await waitFor('send enabled', () => send() && !send().disabled);
    send().click();
  };

  await waitFor('English composer', () => input() && send() && !document.querySelector('dialog[open]'));
  if (phase.startsWith('responses')) return window.nativeSmoke.checkResponses(workspacePath, waitFor, submit);
  if (phase === 'chat') {
    await submit(question);
    await waitFor('tool-backed answer', answered);
    await waitFor('initial checkpoint', async () =>
      (await invoke('load_checkpoint_records', { workspacePath, sessionId: null })).length > 0);
    return;
  }
  if (phase === 'undo') {
    const entries = await stack();
    if (entries.length !== 1 || !entries[0].filesRestored || !entries[0].backupSha) {
      throw new Error('Missing reset history after restart');
    }
    const sessionId = entries[0].sessionId;
    const saved = await invoke('load_session_messages', { workspacePath, sessionId });
    if (saved.messagesJson.includes(question)) throw new Error('Reset did not persist');
    await checkDisk('changed');
    await submit('/undo');
    await waitFor('undo preview', () => dialog() && button('Confirm undo', dialog()));
    button('Confirm undo', dialog()).click();
    await waitFor('answer after undo', answered);
    await waitFor('undo persisted', async () => !(await stack()).length);
    await checkDisk(edit);
    await waitFor('undo prompt settled', () => !dialog());
    if (input()?.value !== '') throw new Error('Undo left text in the composer');
    await window.nativeSmoke.checkQuitReceipt(waitFor, 'en', false);
    return;
  }

  await waitFor('reopened answer', answered);
  if (phase === 'interrupted') {
    await waitFor('reset action', () => button('Reset to here'));
    button('Reset to here').click();
    await waitFor('deletion preview', () => dialog() && button('Show details', dialog()));
    button('Show details', dialog()).click();
    await waitFor('two paths in preview', () =>
      dialog()?.innerText.includes('a-first.txt') && dialog()?.innerText.includes('z-open.txt'));
    button('Reset', dialog()).click();
    await waitFor('partial restore warning', () => button('Review backup'));
    await waitFor('partial restore persisted', async () => {
      const history = await stack();
      return history.length === 1 && history[0].interrupted && !history[0].sessionId && history[0].backupSha;
    });
    if (!answered()) throw new Error('Failed file restore changed the conversation');
    return;
  }
  if (phase === 'recover') {
    await waitFor('reopened backup', () => button('Review backup'));
    button('Review backup').click();
    await waitFor('backup preview', () => dialog() && button('Show details', dialog()));
    button('Show details', dialog()).click();
    await waitFor('lost file preview', () => dialog()?.innerText.includes('a-first.txt'));
    button('Restore backup', dialog()).click();
    await waitFor('recovery saved', async () => !button('Review backup') && !(await stack()).length);
    if (!answered()) throw new Error('Recovering files changed the conversation');
    return;
  }
  if (phase === 'restore') {
    await invoke('write_text_file', { ...file, content: edit });
    await waitFor('reset action', () => button('Reset to here'));
    button('Reset to here').click();
    await waitFor('file preview', () => dialog() && button('Show details', dialog()));
    button('Show details', dialog()).click();
    await waitFor('modified path in preview', () => dialog()?.innerText.includes(file.relativePath));
    button('Reset', dialog()).click();
    await waitFor('reset, draft and undo action', () => input()?.value === question && button('Undo reset'));
    await waitFor('undo recorded', async () => (await stack()).length === 1);
    await checkDisk('changed');
    try {
      await window.nativeSmoke.checkQuitReceipt(waitFor, 'en', true);
      if (input()?.value !== question) throw new Error('Quit check lost the restored draft');
    } finally {
      editDraft('');
    }
    await waitFor('cleared test draft', () => input()?.value === '' && send()?.disabled);
  } else {
    if ((await stack()).length) throw new Error('Consumed undo returned on restart');
    await checkDisk(edit);

    // The same session can be archived, restored, and archived again with an
    // entirely new revision. A stale confirmation must not delete that row.
    const sessions = async (cmd) => JSON.parse((await invoke(cmd, { workspacePath })).sessionsJson);
    const archived = () => sessions('load_archived_sessions');
    const archive = async () => {
      await waitFor('archive action', () => button('Archive'));
      button('Archive').click();
      await waitFor('archive revision', async () => (await archived())[0]?.archivedRevision);
      await waitFor('settings button', () => button('Settings'));
      button('Settings').click();
      await waitFor('archive management', () => dialog() && button('Delete permanently', dialog()));
      return (await archived())[0];
    };
    const first = await archive();
    button('Restore', dialog()).click();
    await waitFor('restored archive', async () => !(await archived()).length &&
      (await sessions('load_sessions')).some((row) => row.id === first.id));
    dialog().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await waitFor('settings closed', () => !dialog());
    await waitFor('restored sidebar', () => button(question));
    button(question).click();
    await waitFor('reopened archived answer', answered);
    const next = await archive();
    if (next.archivedRevision === first.archivedRevision) throw new Error('Archive revision did not change');
    button('Delete permanently', dialog()).click();
    const confirm = () => document.querySelector('button[data-action="confirm-delete"]');
    await waitFor('delete confirmation', confirm);
    confirm().closest('[role="dialog"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await waitFor('canceled deletion', () => dialog() && !confirm() && button('Delete permanently', dialog()));
    if ((await archived()).length !== 1) throw new Error('Canceled deletion lost the session');
    button('Delete permanently', dialog()).click();
    await waitFor('delete confirmation again', confirm);
    confirm().click();
    await waitFor('permanent deletion', async () => !(await archived()).length &&
      !(await sessions('load_sessions')).length &&
      !(await invoke('load_checkpoint_records', { workspacePath, sessionId: first.id })).length);
    await waitFor('compatibility snapshot cleanup', async () => {
      const state = await invoke('load_project_state', { workspacePath });
      return state.stateJson && !state.stateJson.includes(question);
    });
    await checkDisk(edit);
  }
};
