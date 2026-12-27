import type { PaprAppSettings } from '@codepapr/types';
import { normalizeWorkspaceId } from '../../papr/projectRecordScope';
import { appOverrideKey } from '../../papr/levelGrants';
import { normalizeSettings, useAgentStore, type Settings } from '../../store/agentStore';
import { SettingsConfirmButton } from './SettingsConfirmButton';
import { tabResetKeys } from './constants';
import type { SettingsTab, SettingsTabProps } from './types';

interface TabResetProps extends Pick<SettingsTabProps, 'local' | 'update' | 't'> {
  tab: SettingsTab;
  disabled: boolean;
  app: { value: PaprAppSettings | null; onChange: (settings: PaprAppSettings) => void };
}

export function SettingsTabReset({ tab, disabled, app, local, update, t }: TabResetProps) {
  const project = useAgentStore(state => tab === 'app' ? normalizeWorkspaceId(state.workspacePath) : '');
  // A path may itself contain “::”. Only the last separator introduces the app id.
  const scoped = project && app.value ? Object.keys(app.value.appOverrides).filter(
    key => key.startsWith(appOverrideKey(project, '')) && key.lastIndexOf('::') === project.length,
  ) : [];
  let warning = '';
  if (tab === 'app') warning = t.settingsResetApp
    .replace('{count}', String(scoped.length)).replace('{project}', () => project);
  if (tab === 'search' && local.searxngBaseUrl) warning = t.settingsResetSearch;
  if (tab === 'mentor' && (local.explorePrompt || local.scoutPrompt || local.mentorPrompt)) warning = t.settingsResetMentor;

  const reset = () => {
    if (tab === 'app') {
      if (!app.value || project !== normalizeWorkspaceId(useAgentStore.getState().workspacePath)) return;
      const appOverrides = { ...app.value.appOverrides };
      for (const key of scoped) delete appOverrides[key];
      app.onChange({ ...app.value, appOverrides });
      return;
    }
    const defaults = normalizeSettings({});
    if (tab === 'mcp') return update({ mcp: { ...defaults.mcp, servers: local.mcp.servers } });
    const patch: Partial<Settings> = Object.fromEntries(tabResetKeys()[tab].map(key => [key, defaults[key]]));
    if (tab === 'llm') {
      // A missing built-in id would otherwise select the first unrelated profile.
      const present = (id: string) => local.modelProfiles.some(profile => profile.id === id);
      if (!present(defaults.primaryProfileId)) delete patch.primaryProfileId;
      if (!present(defaults.fastProfileId)) {
        delete patch.fastProfileId;
        delete patch.fastModelEnabled;
      }
      if (!present(defaults.mentorProfileId)) {
        delete patch.mentorProfileId;
        delete patch.mentorEnabled;
      }
    }
    update(patch);
  };

  return (
    <SettingsConfirmButton key={tab + project} t={t} disabled={disabled || (tab === 'app' && !scoped.length)}
      title={t.settingsResetTab} warning={warning} onApply={reset}
      className="rounded-lg border border-line px-3 py-1.5 text-xs text-fg-muted transition-colors hover:border-danger-bg hover:text-danger disabled:opacity-50">
      &#8634;
    </SettingsConfirmButton>
  );
}
