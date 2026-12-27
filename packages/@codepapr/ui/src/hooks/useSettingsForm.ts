import { useEffect, useRef, useState } from 'react';
import { mergeSettingsDraft, useAgentStore, type Settings } from '../store/agentStore';
import { normalizeSettingsUpdate } from '../store/internals/settingsNormalizer';
import { useThemeStore } from '../store/themeStore';
import { getTranslation } from '../utils/i18n';
import { hasSettingsConflict } from '../utils/appSettingsStorage';
import { editedSettings } from '../utils/settingsMerge';
import { queueSettingsFormSave, settingsUnavailableMessage } from '../utils/settingsFormStorage';
import { useAppPermissionDraft } from './useAppPermissionDraft';
import { confirmMcpCredentialReuse, saveSettingsAndSyncMcp } from '../components/settings/mcpSettingsDraft';

type Key = keyof Settings;

/** The modal mounts after restore. Keep one immutable baseline and submit only
 *  explicitly edited fields so background changes (e.g. recents) survive. */
export function useSettingsForm(showApps = false) {
  const [initial, setInitial] = useState(() => useAgentStore.getState().settings);
  const [local, setLocal] = useState(initial);
  const edited = useRef(new Set<Key>());
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [merge, setMerge] = useState<Awaited<ReturnType<typeof mergeSettingsDraft>>>();
  const conflicted = useAgentStore(hasSettingsConflict);
  const busy = useRef(false);
  const retryRefresh = useRef(false);
  const mounted = useRef(false);
  const app = useAppPermissionDraft(showApps);
  const draft = () => editedSettings(initial, local, edited.current);
  const hasChanges = () => app.changed || Object.keys(draft()).length > 0;
  const t = getTranslation(local.lang);
  const persistable = useAgentStore((state) => state._settingsPersistable);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const update = (partial: Partial<Settings>) => {
    for (const key of Object.keys(partial)) edited.current.add(key as Key);
    // Only changes to profile selection or content require deriving the flat model fields.
    const profiles = partial.modelProfiles || partial.primaryProfileId || partial.fastProfileId || partial.mentorProfileId;
    setLocal((current) => {
      if (!profiles) return { ...current, ...partial };
      // A profile switch must not trim unfinished commands on the MCP tab.
      const next = normalizeSettingsUpdate(current, partial);
      return { ...next, mcp: partial.mcp ?? current.mcp };
    });
  };

  const close = () => {
    if (busy.current) return;
    const state = useAgentStore.getState();
    if (state._settingsPersistable) useThemeStore.getState().applyFromSettings(state.settings);
    state.setShowSettings(false);
  };

  const recover = async () => {
    if (busy.current || !persistable) return;
    busy.current = true;
    setSaving(true);
    try {
      const result = await mergeSettingsDraft(draft());
      if (!mounted.current) return;
      setInitial(result.latest);
      edited.current = new Set(result.edited);
      setLocal(result.mine);
      setMerge(result);
      setSaveError('');
    } catch (error) {
      if (mounted.current) setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      busy.current = false;
      if (mounted.current) setSaving(false);
    }
  };

  const choose = (side: 'mine' | 'theirs') => {
    if (app.conflict) return app.choose(side);
    if (!merge) return;
    setLocal(merge[side]);
    setMerge({ ...merge, conflicts: [] });
  };

  const save = async () => {
    if (busy.current || !persistable || app.conflict || merge?.conflicts.length) return;
    const changes = draft();
    if (!app.changed && !Object.keys(changes).length && !retryRefresh.current) return close();
    if (changes.mcp && !confirmMcpCredentialReuse(initial.mcp, changes.mcp, local.lang)) return;

    busy.current = true;
    setSaving(true);
    setSaveError('');
    let permissionsSaved = false;
    let reviewPermissions = false;
    let warning = '';
    try {
      await queueSettingsFormSave(async () => {
        if (app.changed) {
          permissionsSaved = await app.save();
          if (!permissionsSaved) {
            reviewPermissions = true;
            return;
          }
        }
        warning = await saveSettingsAndSyncMcp(changes, retryRefresh.current);
      });
      if (reviewPermissions) return;
      edited.current.clear();
      retryRefresh.current = !!warning;
      if (!mounted.current) return;
      if (warning) {
        const saved = useAgentStore.getState().settings;
        setInitial(saved);
        setLocal(saved);
        setSaveError(warning);
      } else useAgentStore.getState().setShowSettings(false);
    } catch (error) {
      if (!mounted.current) return;
      const partial = local.lang === 'en' ? 'App permissions were saved. Other settings were not saved.'
        : local.lang === 'zh-TW' ? '應用權限已儲存，其他設定儲存失敗。' : '应用权限已保存，其他设置保存失败。';
      const prefix = permissionsSaved ? partial : t.appPermSaveFailed;
      setSaveError(`${prefix} ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      busy.current = false;
      if (mounted.current) setSaving(false);
    }
  };

  return {
    local, update, app, hasChanges, close, save, saving, persistable,
    conflicted, recover, choose, conflicts: app.conflict ? ['appPermissions' as const] : merge?.conflicts,
    saveError: persistable ? saveError : settingsUnavailableMessage(local.lang),
  };
}
