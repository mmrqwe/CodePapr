import { useId } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { save } from '@tauri-apps/plugin-dialog';
import { BUILTIN_THEMES, getBuiltinTheme } from '../../theme/themes';
import type { CustomThemeRecord, ThemeMode } from '../../theme/types';
import { useThemeStore } from '../../store/themeStore';
import { useAgentStore } from '../../store/agentStore';
import { toast } from '../../store/toastStore';
import { FieldCard, FieldLabel, ToggleField } from '../forms';
import { IntegerSettingField } from './IntegerSettingField';
import { ThemeImportFields, type ThemeImportProps } from './ThemeImportFields';
import { SettingsConfirmButton } from './SettingsConfirmButton';

const ACCENT_PRESETS = [
  '#6366F1',
  '#d9673e',
  '#4f8cff',
  '#88c0d0',
  '#268bd2',
  '#0ea5e9',
  '#22c55e',
  '#f59e0b',
  '#ef4444',
  '#d946ef',
  '#f472b6',
  '#14b8a6',
];

/** 组件迁移（Phase 3）完成前，新浅色主题不能完整渲染。 */
const EXPERIMENTAL_THEME_IDS = new Set(['solarized-light']);

function themeOptions(
  mode: ThemeMode,
  customThemes: Record<string, { name: string; mode: ThemeMode }>,
  lang: string,
): Array<{ id: string; label: string }> {
  const experimentalSuffix =
    lang === 'en' ? ' (Experimental)' : lang === 'zh-TW' ? '（實驗性）' : '（实验性）';
  const builtin = BUILTIN_THEMES.filter((t) => t.mode === mode).map((t) => ({
    id: t.id,
    label: EXPERIMENTAL_THEME_IDS.has(t.id) ? `${t.name}${experimentalSuffix}` : t.name,
  }));
  const custom = Object.entries(customThemes)
    .filter(([, record]) => record.mode === mode)
    .map(([id, record]) => ({ id, label: record.name }));
  return [...builtin, ...custom];
}

export function SettingsAppearanceTab(props: ThemeImportProps) {
  const { local, update, t, currentLang } = props;
  const lightSelect = useId();
  const darkSelect = useId();
  const lightOptions = themeOptions('light', local.customThemes, currentLang);
  const darkOptions = themeOptions('dark', local.customThemes, currentLang);

  const selectAccent = (accent: string | null) => {
    update({ accent });
  };

  const exportThemeRecord = async (record: CustomThemeRecord) => {
    try {
      const safeName = record.name.replace(/[^\w\u4e00-\u9fa5-]+/g, '-') || 'theme';
      const filePath = await save({
        title: t.themeCustomExport,
        defaultPath: `${safeName}.codepapr-theme.json`,
        filters: [{ name: 'CodePapr Theme', extensions: ['json'] }],
      });
      if (!filePath) return;
      const payload: CustomThemeRecord = {
        name: record.name,
        mode: record.mode,
        tokens: record.tokens,
      };
      await invoke('export_text_file', {
        savePath: filePath,
        content: JSON.stringify(payload, null, 2),
        workspacePath: useAgentStore.getState().workspacePath || null,
      });
      toast.success(t.themeCustomExportSuccess);
    } catch (e) {
      toast.error(`${t.themeCustomExportError}: ${e}`);
    }
  };

  /** 导出当前生效的主题（内置或自定义），无需选择。 */
  const exportCurrentTheme = async () => {
    const themeId = useThemeStore.getState().resolvedThemeId;
    const custom = local.customThemes[themeId];
    if (custom) {
      await exportThemeRecord(custom);
      return;
    }
    const record = getBuiltinTheme(themeId) ?? getBuiltinTheme('paper-light');
    if (record) {
      await exportThemeRecord({ name: record.name, mode: record.mode, tokens: record.tokens });
    }
  };

  const deleteCustomTheme = (id: string) => {
    const next = { ...local.customThemes };
    delete next[id];
    update({
      customThemes: next,
      ...(local.lightTheme === id ? { lightTheme: 'paper-light' } : {}),
      ...(local.darkTheme === id ? { darkTheme: 'paper-dark' } : {}),
    });
  };

  const customIds = Object.keys(local.customThemes);

  return (
    <div className="space-y-5">
      <FieldCard>
        <FieldLabel className="mb-3">{t.themeSelect}</FieldLabel>
        <div className="space-y-4">
          <div>
              <label htmlFor={lightSelect} className="mb-1 block text-xs font-medium text-fg-muted">
              {t.themeLightSelect}
            </label>
            <select
                id={lightSelect}
              value={local.lightTheme}
              onChange={(e) => update({ lightTheme: e.target.value })}
              title={t.themeLightSelectDesc}
              className="w-full cursor-pointer rounded-xl border border-line bg-base px-4 py-3 text-sm text-fg focus:border-accent-soft focus:outline-none"
            >
              {lightOptions.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
          <div>
              <label htmlFor={darkSelect} className="mb-1 block text-xs font-medium text-fg-muted">
              {t.themeDarkSelect}
            </label>
            <select
                id={darkSelect}
              value={local.darkTheme}
              onChange={(e) => update({ darkTheme: e.target.value })}
              title={t.themeDarkSelectDesc}
              className="w-full cursor-pointer rounded-xl border border-line bg-base px-4 py-3 text-sm text-fg focus:border-accent-soft focus:outline-none"
            >
              {darkOptions.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
          <ToggleField
            checked={local.followSystem}
            onChange={(checked) => update(checked
              ? { followSystem: true }
              : { followSystem: false, themeMode: useThemeStore.getState().mode })}
            label={t.themeFollowSystem}
            desc={t.themeFollowSystemDesc}
            title={t.themeFollowSystemDesc}
          />
        </div>
      </FieldCard>

      <FieldCard>
        <ToggleField
          checked={local.chatBordersEnabled}
          onChange={(checked) => update({ chatBordersEnabled: checked })}
          label={t.chatBorders}
          desc={t.chatBordersDesc}
          title={t.chatBordersDesc}
        />
      </FieldCard>

      <FieldCard>
        <IntegerSettingField
          label={t.chatRenderBatchRounds} hint={t.chatRenderBatchRoundsHint}
          min={1} max={50} value={local.chatRenderBatchRounds}
          change={chatRenderBatchRounds => update({ chatRenderBatchRounds })}
        />
      </FieldCard>

      <FieldCard>
        <FieldLabel className="mb-3">{t.themeAccent}</FieldLabel>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => selectAccent(null)}
            title={t.themeAccentReset}
            className={`rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
              local.accent === null
                ? 'border-accent-soft bg-accent-soft text-fg'
                : 'border-line text-fg-muted hover:border-line-strong hover:text-fg'
            }`}
          >
            {t.themeAccentReset}
          </button>
          {ACCENT_PRESETS.map((hex) => (
            <button
              key={hex}
              type="button"
              onClick={() => selectAccent(hex)}
              title={hex}
              className={`h-8 w-8 rounded-full border-2 transition-transform hover:scale-110 ${
                local.accent === hex ? 'border-white' : 'border-transparent'
              }`}
              style={{ background: hex }}
            />
          ))}
          <label className="ml-1 flex cursor-pointer items-center gap-1.5 rounded-lg border border-line px-2 py-1.5 text-xs text-fg-muted hover:text-fg">
            <input
              type="color"
              value={local.accent ?? '#6366f1'}
              onChange={(e) => selectAccent(e.target.value)}
              className="h-5 w-7 cursor-pointer border-0 bg-transparent p-0"
              title={t.themeAccent}
            />
            {local.accent ?? t.themeAccentReset}
          </label>
        </div>
      </FieldCard>

      <FieldCard>
        <FieldLabel className="mb-3">{t.themeCustomExport}</FieldLabel>
        <button
          type="button"
          onClick={() => void exportCurrentTheme()}
          className="rounded-xl border border-accent-soft px-5 py-2 text-sm font-medium text-accent-text transition-colors hover:border-accent hover:bg-accent-soft"
        >
          {t.themeExportCurrent}
        </button>
      </FieldCard>

      <FieldCard padding="loose">
        <FieldLabel className="mb-3">{t.themeCustomThemes}</FieldLabel>

        {customIds.length === 0 && <p className="mb-3 text-xs text-fg-muted">{t.themeCustomNone}</p>}
        <div className="mb-4 space-y-2">
          {customIds.map((id) => {
            const record = local.customThemes[id];
            const inUse = local.lightTheme === id || local.darkTheme === id;
            return (
              <div
                key={id}
                className={`flex items-center gap-3 rounded-xl border px-4 py-2.5 ${
                  inUse ? 'border-accent-soft bg-accent-soft' : 'border-line bg-base'
                }`}
              >
                <div className="flex items-center gap-2">
                  <span
                    className="inline-block h-4 w-4 rounded-full border border-white/20"
                    style={{ background: record.tokens['accent'] ?? '#888' }}
                  />
                  <span className="text-sm font-medium text-fg">{record.name}</span>
                </div>
                <span className="rounded bg-control px-1.5 py-0.5 text-[10px] text-fg-muted">
                  {record.mode === 'dark' ? t.themeDarkSelect : t.themeLightSelect}
                </span>
                {inUse && <span className="text-xs text-accent-text">✓</span>}
                <div className="flex-1" />
                <SettingsConfirmButton t={t} title={t.themeCustomDelete} confirmLabel={t.themeCustomDelete}
                  warning={t.themeCustomDeleteConfirm.replace('{name}', () => record.name)}
                  onApply={() => deleteCustomTheme(id)}
                  className="rounded-lg border border-line px-3 py-1.5 text-xs text-fg-muted transition-colors hover:border-danger-bg hover:text-danger"
                />
              </div>
            );
          })}
        </div>

        <ThemeImportFields {...props} />
      </FieldCard>
    </div>
  );
}
