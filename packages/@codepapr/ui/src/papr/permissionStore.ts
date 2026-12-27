import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import type { PaprAppSettings } from '@codepapr/types';
import { mergePermissions, samePermissions } from './permissionEdits';
import { LOCAL_ORDER } from './levelGrants';

interface PermissionState {
  appSettings: PaprAppSettings | null;
  setAppSettings: (settings: PaprAppSettings) => void;
  clearAll: () => void;
}

export const usePermissionStore = create<PermissionState>()((set) => ({
  appSettings: null,

  setAppSettings: (settings) => {
    set({ appSettings: settings });
  },

  clearAll: () => {
    set({ appSettings: null });
  },
}));

/** Never overwrite newer permissions with a delayed response or turn a failed
 *  read into editable defaults that would erase application-specific limits. */
export async function loadAppPermissions(signal?: AbortSignal): Promise<PaprAppSettings> {
  const before = usePermissionStore.getState().appSettings;
  const loaded = await invoke<PaprAppSettings>('papr_get_app_settings');
  signal?.throwIfAborted();
  const { appSettings, setAppSettings } = usePermissionStore.getState();
  if (appSettings && appSettings !== before) return appSettings;
  validatePermissions(loaded);
  if (samePermissions(appSettings, loaded)) return appSettings!;
  setAppSettings(loaded);
  return loaded;
}

export function validatePermissions(loaded: PaprAppSettings): void {
  if (!loaded || !LOCAL_ORDER.includes(loaded.defaultLocal) || typeof loaded.defaultNetwork !== 'boolean'
    || !loaded.appOverrides || typeof loaded.appOverrides !== 'object' || Array.isArray(loaded.appOverrides)
    || Object.values(loaded.appOverrides).some((rule) =>
      !rule || !LOCAL_ORDER.includes(rule.local) || typeof rule.network !== 'boolean')) {
    throw new Error('Invalid application permissions');
  }
}

export async function savePermissionDraft(expected: PaprAppSettings, desired: PaprAppSettings) {
  for (let attempt = 0; attempt < 3; attempt++) {
    // The nested edit cannot be deserialized as a complete settings document
    // by an older host that only supports unconditional replacement.
    const latest = await invoke<PaprAppSettings | null>('papr_set_app_settings', {
      settings: { expected, desired },
    });
    if (latest == null) return { saved: desired } as const;
    validatePermissions(latest);
    const merge = mergePermissions(expected, desired, latest);
    if (merge.conflict) return { merge } as const;
    if (samePermissions(merge.mine, latest)) return { saved: latest } as const;
    expected = latest;
    desired = merge.mine;
  }
  throw new Error('Application permissions keep changing. Retry the save.');
}
