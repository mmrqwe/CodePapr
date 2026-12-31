// Runs only in the isolated, hidden Windows integration test.
(async () => {
  const { invoke, transformCallback } = window.__TAURI_INTERNALS__;
  const report = (payload) => invoke('plugin:event|emit', { event: 'codepapr:native-smoke', payload });
  const waitFor = async (label, check) => {
    for (let attempt = 0; attempt < 120; attempt++) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('Timed out waiting for ' + label + ' / ' + document.body.innerText.slice(0, 800));
  };

  try {
    await waitFor('React', () => document.querySelector('#root button'));
    const { path: workspacePath } = await invoke('ensure_default_project');
    await waitFor('first workspace save', async () => {
      const { settingsJson } = await invoke('load_app_settings');
      return JSON.parse(settingsJson)?.recentWorkspaces?.some(({ path }) => path === workspacePath);
    });

    const { phase, url, lite } = window.nativeSmoke;
    if (phase !== 'welcome') {
      const { settingsJson } = await invoke('load_app_settings');
      const settings = JSON.parse(settingsJson);
      const id = phase.startsWith('responses') ? 'native-responses' : 'native';
      const selected = settings.modelProfiles.find(profile => profile.id === id);
      if (settings.primaryProfileId !== id || selected?.baseURL !== url) {
        throw new Error('The local model was not restored');
      }
      await window.nativeSmoke.checkConversation(workspacePath, waitFor);
      if (phase === 'verify') await window.nativeSmoke.stageResponses();
      await report('ok');
      return;
    }
    await waitFor('welcome', () => document.querySelector('dialog[open] #onboarding-key'));
    const skip = Array.from(document.querySelectorAll('dialog[open] button'))
      .find(button => /^(Skip|跳过|跳過)$/.test(button.textContent.trim()));
    if (!skip) throw new Error('No skip action');
    const key = document.getElementById('onboarding-key');
    const editKey = text => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(key, text);
      key.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const draft = 'native-setup-draft-174';
    try {
      editKey(draft);
      await waitFor('setup draft', () => document.querySelector('dialog[open] button[type="submit"]:enabled'));
      await window.nativeSmoke.checkQuitReceipt(waitFor, document.documentElement.lang, true);
      const { settingsJson } = await invoke('load_app_settings');
      if (key.value !== draft || settingsJson.includes(draft)) {
        throw new Error('Quit check lost or implicitly saved setup input');
      }
    } finally {
      editKey('');
    }
    await waitFor('setup cleared', () => document.querySelector('dialog[open] button[type="submit"]:disabled'));
    skip.click();
    await waitFor('welcome dismissed', () => !document.querySelector('dialog[open]'));

    const file = { workspacePath, relativePath: '原生验证.txt' };
    const content = '  CodePapr\n中文 🚀';
    await invoke('write_text_file', { ...file, content });
    const read = await invoke('read_text_file', file);
    if (read.content !== content || read.totalLines !== 2) throw new Error('File round trip mismatch');

    const queueRead = () => invoke('enqueue_workspace_task', { ...file, taskType: 'read_file' });
    const taskId = await queueRead();
    if (!Number.isSafeInteger(taskId)) throw new Error('Invalid workspace task ID');
    await waitFor('queued read', async () => {
      const poll = await invoke('poll_workspace_task', { taskId });
      if (!poll.done) return false;
      if (poll.result?.id !== taskId || poll.result.type !== 'readFile' ||
          poll.result.result?.Ok?.content !== content) throw new Error('Workspace task result mismatch');
      return true;
    });
    if (!await invoke('cancel_workspace_task', { taskId: await queueRead() })) {
      throw new Error('Workspace task cancellation failed');
    }

    let disabledFamilies, previousFamilies;
    if (lite) {
      for (const name of ['lsp_list_components', 'agent_runtime_start', 'check_syntax']) {
        const missing = await invoke(name).then(() => false, error => /not found/i.test(String(error)));
        if (!missing) throw new Error('Unexpected Lite command: ' + name);
      }
      await invoke('start_workspace_watcher', { workspacePath });
    } else {
      let runtimeId = await invoke('agent_runtime_start');
      let pong = false;
      await invoke('plugin:event|listen', {
        event: 'agent-runtime://frame',
        target: { kind: 'Any' },
        handler: transformCallback(({ payload }) => {
          if (payload.runtimeId === runtimeId && payload.message?.type === 'pong') pong = true;
        }),
      });
      await invoke('agent_runtime_send', { runtimeId, line: JSON.stringify({ type: 'ping' }) });
      await waitFor('sidecar pong', () => pong);

      disabledFamilies = async () => (await invoke('lsp_list_components')).families
        .filter((item) => !item.enabled).map((item) => item.familyId);
      previousFamilies = await disabledFamilies();
      await invoke('lsp_set_disabled_families', { families: ['typescript'] });
      await invoke('start_workspace_watcher', { workspacePath });
      // Lose the private host while the sidecar is idle. Listeners must receive
      // an exit immediately, without waiting for their next heartbeat.
      const oldId = runtimeId;
      let disconnected = false;
      await invoke('plugin:event|listen', {
        event: 'agent-runtime://exit',
        target: { kind: 'Any' },
        handler: transformCallback(({ payload }) => {
          if (payload.runtimeId === oldId) disconnected = true;
        }),
      });
      await invoke('plugin:event|emit', { event: 'codepapr:native-host-stop', payload: null });
      await waitFor('agent exit on host loss', () => disconnected);
      const reads = await Promise.all(Array.from({ length: 3 }, () => invoke('read_text_file', file)));
      if (reads.some(({ content: value }) => value !== content)) throw new Error('Reconnect lost file data');
      runtimeId = await invoke('agent_runtime_start');
      if (runtimeId === oldId) throw new Error('Runtime ID reused after reconnect');
      const rejected = await invoke('agent_runtime_stop', { runtimeId: oldId }).then(() => false, () => true);
      if (!rejected) throw new Error('Stale stop accepted');
      pong = false;
      await invoke('agent_runtime_send', { runtimeId, line: JSON.stringify({ type: 'ping' }) });
      await waitFor('sidecar pong after host replacement', () => pong);
      await invoke('agent_runtime_stop', { runtimeId });
    }

    // A real host-owned backend must stop on update. The fixture never binds
    // a port, contacts an API or depends on a package manager.
    let changed = false;
    await invoke('plugin:event|listen', {
      event: 'workspace-files-changed',
      target: { kind: 'Any' },
      handler: transformCallback(() => { changed = true; }),
    });
    await invoke('write_text_file', { workspacePath, relativePath: '自动刷新.txt', content: 'changed' });
    await waitFor('file notification after host replacement', () => changed);
    await invoke('stop_workspace_watcher');
    if (!lite) {
      const restoredFamilies = await disabledFamilies();
      if (!restoredFamilies.includes('typescript')) throw new Error('Host lost disabled language servers');
      await invoke('lsp_set_disabled_families', { families: previousFamilies });
    }

    const app = { workspacePath, scope: 'workspace', appId: 'native-check' };
    const logo = (version) => btoa(String.fromCharCode(137, 80, 78, 71, 13, 10, 26, 10, 0, 255, 253,
      version === 'v1' ? 128 : 129));
    const checkLogo = async (version) => {
      const image = await invoke('read_image_file', {
        workspacePath, relativePath: '.CodePapr/apps/native-check/logo.png',
      });
      if (image.data !== logo(version) || image.bytes !== 12) throw new Error('App logo mismatch for ' + version);
    };
    const install = (version) => invoke('papr_install_app_files', {
      ...app,
      files: [
        { relative_path: 'manifest.json', content: JSON.stringify({ spec: 'papr/0.1', name: 'Test', version }) },
        { relative_path: 'index.html', content: version },
        { relative_path: 'logo.png', content: { base64: logo(version) } },
        { relative_path: 'data/notes.txt', content: version },
        { relative_path: 'server.cjs', content: 'console.log("ready"); setTimeout(() => {}, 30000);' },
      ],
    });
    await window.nativeSmoke.checkAppPermissions();
    await install('v1');
    await checkLogo('v1');
    const index = '.CodePapr/apps/native-check/index.html';
    for (const includeCodepaprApps of [false, true]) {
      const scope = { workspacePath, includeCodepaprApps };
      const files = await invoke('list_workspace_files', { ...scope, maxDepth: 6 });
      const text = await invoke('search_workspace_text', { ...scope, query: 'v1' });
      const paths = await invoke('search_workspace_paths', { ...scope, query: 'index.html' });
      for (const entries of [files.entries, text.matches, paths.matches]) {
        if (entries.some(entry => entry.path === index) !== includeCodepaprApps) {
          throw new Error('App search scope mismatch: ' + JSON.stringify(entries.map(e => e.path)));
        }
      }
    }
    if (!lite) {
      const { pid } = await invoke('start_app_background_command', {
        workspacePath, appId: app.appId, command: 'node', args: ['server.cjs'],
      });
      await waitFor('app backend', async () => {
        const processes = await invoke('list_background_processes', { workspacePath });
        return processes.some((p) => p.pid === pid && p.appDir && p.logTail.includes('ready'));
      });
      await install('v2');
      await checkLogo('v2');
      if (await invoke('background_process_alive', { pid })) throw new Error('Stale backend after update');
    }
    await invoke('papr_uninstall_app', { ...app, removeData: false });
    const { settingsJson } = await invoke('load_app_settings');
    const local = { id: 'native', name: 'Fixture', apiMode: 'local', apiFormat: 'openai',
      model: 'native-local', baseURL: url, apiKey: '', maxTokens: 4096 };
    await invoke('save_app_settings', { settingsJson: JSON.stringify({
      ...JSON.parse(settingsJson), lang: 'en', modelProfiles: [local], primaryProfileId: local.id,
      fastProfileId: local.id, mentorProfileId: local.id, fastModelEnabled: false, agentToolProfile: lite ? 'default' : 'minimal',
    }) });
    await report('ok');
  } catch (error) {
    await report(String(error));
  }
})();
