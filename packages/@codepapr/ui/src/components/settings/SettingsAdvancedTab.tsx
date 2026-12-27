import { FieldCard, SelectField } from '../forms';
import { IntegerSettingField } from './IntegerSettingField';
import { detectPlatform } from '../../utils/pathComparison';
import type { SettingsTabProps } from './types';

export function SettingsAdvancedTab({ local, update, t, currentLang }: SettingsTabProps) {
  const graphFields = [
    ['projectGraphMaxDepth', t.projectGraphMaxDepthLabel, t.projectGraphMaxDepthHint, 20],
    ['projectGraphMaxFiles', t.projectGraphMaxFilesLabel, t.projectGraphMaxFilesHint],
    ['projectGraphMaxEdges', t.projectGraphMaxEdgesLabel, t.projectGraphMaxEdgesHint],
    ['projectGraphMaxTreeEntries', t.projectGraphMaxTreeEntriesLabel, t.projectGraphMaxTreeEntriesHint],
  ] as const;
  return (
    <div className="space-y-5">
      <div className="rounded-2xl border border-warn-bg bg-warn-bg px-5 py-5">
        <label className="flex cursor-pointer items-center gap-3">
          <input
            type="checkbox"
            checked={local.folderAccessYolo}
            onChange={(e) => update({ folderAccessYolo: e.target.checked })}
            className="h-4 w-4 cursor-pointer rounded border-line-strong bg-base accent-warn"
          />
          <span className="text-sm font-semibold text-warn">{t.folderAccessYoloLabel}</span>
        </label>
        <p className="mt-2 text-[11px] leading-relaxed text-fg-soft">{t.folderAccessYoloHint}</p>
      </div>

      <FieldCard padding="loose">
        <label className="mb-2 block text-xs font-semibold uppercase tracking-[0.18em] text-fg-muted">
          {t.contextCompactionSettings}
        </label>
        <p className="mb-4 text-[11px] leading-relaxed text-fg-soft">{t.contextCompactionDesc}</p>
        <div className="grid gap-5 md:grid-cols-3">
          <SelectField
            label={t.compactionModelLabel}
            value={local.compactionModel}
            onChange={(e) => update({ compactionModel: e.target.value as 'fast' | 'primary' })}
            title={t.compactionModelLabel}
          >
            <option value="fast">{t.compactionModelFast}</option>
            <option value="primary">{t.compactionModelPrimary}</option>
          </SelectField>
          <IntegerSettingField
            label={t.compactionMaxTokensLabel} hint={t.compactionMaxTokensHint}
            min={100} max={100_000} value={local.compactionMaxTokens}
            change={compactionMaxTokens => update({ compactionMaxTokens })}
          />
          <div>
            <label className="mb-2 block text-xs font-semibold uppercase tracking-[0.18em] text-fg-muted">
              {t.compactionTemperatureLabel}: <span className="font-mono text-accent-text">{local.compactionTemperature}</span>
            </label>
            <input
              type="range"
              min="0"
              max="2"
              step="0.1"
              value={local.compactionTemperature}
              onChange={(e) => update({ compactionTemperature: parseFloat(e.target.value) })}
            title={t.compactionTemperatureHint}
            className="mt-3 w-full cursor-pointer accent-accent"
          />
        </div>
        </div>
      </FieldCard>

      <FieldCard padding="loose">
        <label className="mb-3 block text-xs font-semibold uppercase tracking-[0.18em] text-fg-muted">
          {t.streamOutputSettings}
        </label>
        <div className="grid gap-5 md:grid-cols-2">
          <IntegerSettingField
            label={t.streamIdleTimeoutLabel} min={10} max={1800}
            value={Math.round(local.streamIdleTimeoutMs / 1000)}
            change={seconds => update({ streamIdleTimeoutMs: seconds * 1000 })}
          />
        </div>
      </FieldCard>

      <FieldCard padding="loose">
        <label className="mb-3 block text-xs font-semibold uppercase tracking-[0.18em] text-fg-muted">
          {t.embeddedBrowserEngine}
        </label>
        <select
          value={local.browserEngine}
          onChange={(e) => update({ browserEngine: e.target.value as 'embedded' | 'headless' })}
          className="w-full cursor-pointer rounded-xl border border-line bg-base px-4 py-3 text-sm text-fg focus:border-accent-soft focus:outline-none"
        >
          <option value="embedded">{t.embeddedBrowserEngineEmbedded}</option>
          <option value="headless">{t.embeddedBrowserEngineHeadless}</option>
        </select>
        {(detectPlatform() === 'win32' || local.browserEngine === 'headless') && (
          <div className="mt-4">
            <SelectField
              label={t.browserRendering}
              aria-label={t.browserRendering}
              value={local.browserSoftwareRendering ? 'software' : 'auto'}
              onChange={(e) => update({ browserSoftwareRendering: e.target.value === 'software' })}
              hint={t.browserRenderingHint}
            >
              <option value="auto">{t.browserRenderingAuto}</option>
              <option value="software">{t.browserRenderingSoftware}</option>
            </SelectField>
          </div>
        )}
      </FieldCard>

      <FieldCard padding="loose">
        <h3 className="mb-4 text-xs font-semibold uppercase tracking-[0.18em] text-fg-muted">{t.goalSettingsTitle}</h3>
        <div className="grid gap-5 md:grid-cols-2">
          <IntegerSettingField
            label={t.goalMaxIterationsLabel} title={t.goalMaxIterationsHint}
            min={1} max={100} value={local.goalMaxIterations}
            change={goalMaxIterations => update({ goalMaxIterations })}
          />
        </div>
        <div className="mt-4 grid gap-5 md:grid-cols-3">
          <SelectField
            label={t.verifierModelTierLabel}
            value={local.verifierModelTier}
            onChange={(e) => update({ verifierModelTier: e.target.value as 'fast' | 'primary' | 'mentor' })}
            title={t.verifierModelTierLabel}
          >
            <option value="fast">{t.verifierModelTierFast}</option>
            <option value="primary">{t.verifierModelTierPrimary}</option>
            <option value="mentor">{t.verifierModelTierMentor}</option>
          </SelectField>
          <IntegerSettingField
            label={t.verifierMaxTokensLabel} title={t.verifierMaxTokensHint}
            min={100} max={10_000} value={local.verifierMaxTokens}
            change={verifierMaxTokens => update({ verifierMaxTokens })}
          />
          <div>
            <label className="mb-2 block text-xs font-semibold uppercase tracking-[0.18em] text-fg-muted">{t.verifierTemperatureLabel}: <span className="font-mono text-accent-text">{local.verifierTemperature}</span></label>
            <input type="range" min="0" max="2" step="0.1" value={local.verifierTemperature}
              onChange={(e) => update({ verifierTemperature: parseFloat(e.target.value) })}
              title={t.verifierTemperatureHint}
              className="mt-3 w-full cursor-pointer accent-accent" />
          </div>
        </div>
      </FieldCard>

      <FieldCard padding="loose">
        <h3 className="mb-1 text-xs font-semibold uppercase tracking-[0.18em] text-fg-muted">{t.workspaceProjectGraph}</h3>
        <div className="mt-4 grid gap-5 md:grid-cols-2">
          {graphFields.map(([key, label, hint, max]) => (
            <IntegerSettingField key={key} label={label} title={hint} min={0} max={max}
              value={local[key]} change={value => update({ [key]: value })}
            />
          ))}
        </div>
      </FieldCard>

      <FieldCard padding="loose">
        <h3 className="mb-4 text-xs font-semibold uppercase tracking-[0.18em] text-fg-muted">{t.systemPrompt}</h3>
        <textarea
          value={local.systemPrompt}
          onChange={(e) => update({ systemPrompt: e.target.value })}
          rows={5}
          placeholder={currentLang === 'en' ? 'e.g. Always respond in English. Prefer functional style.' : currentLang === 'zh-TW' ? '例如：始終使用繁體中文回覆。偏好函數式風格。' : '例如：始终使用中文回复。偏好函数式风格。'}
          className="w-full resize-y rounded-xl border border-line bg-base px-4 py-3 text-sm text-fg placeholder:text-fg-muted focus:border-accent-soft focus:outline-none"
        />
      </FieldCard>
    </div>
  );
}
