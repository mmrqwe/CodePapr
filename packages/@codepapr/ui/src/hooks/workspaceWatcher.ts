import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

// The native watcher is a single resource. A late stop for the previous
// workspace must finish before starting the next one.
let transition = Promise.resolve();
function updateWatcher(path?: string) {
  transition = transition.then(async () => {
    if (path) await invoke('start_workspace_watcher', { workspacePath: path });
    else await invoke('stop_workspace_watcher');
  }).catch((error) => console.warn('Workspace watcher unavailable', error));
}

export function watchWorkspace(path: string, refresh: (filesChanged: boolean) => void) {
  let stopped = false;
  let filesChanged = false;
  let unlisten: (() => void) | undefined;
  const notify = () => {
    if (stopped || document.hidden) return;
    const changed = filesChanged;
    filesChanged = false;
    refresh(changed);
  };
  window.addEventListener('focus', notify);
  document.addEventListener('visibilitychange', notify);
  void listen<void>('workspace-files-changed', () => {
    filesChanged = true;
    notify();
  }).then((cleanup) => {
    if (stopped) cleanup?.();
    else unlisten = cleanup;
  }).catch(() => undefined);
  updateWatcher(path);
  return () => {
    stopped = true;
    unlisten?.();
    updateWatcher();
    window.removeEventListener('focus', notify);
    document.removeEventListener('visibilitychange', notify);
  };
}
