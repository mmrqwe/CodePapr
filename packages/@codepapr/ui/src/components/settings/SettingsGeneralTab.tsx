import { useId, useState } from 'react';
import { MINIMAL_AGENT_TOOLS } from '@codepapr/core';
import { LicenseModal } from '../LicenseModal';
import type { Lang } from '../../utils/i18n';
import { FieldCard, ToggleField } from '../forms';
import type { SettingsTabProps } from './types';
import { SettingsArchivedSessions } from './SettingsArchivedSessions';

export function SettingsGeneralTab({ local, update, t, currentLang }: SettingsTabProps) {
  const [showLicense, setShowLicense] = useState(false);
  const langId = useId();
  const toolsId = useId();

  return (
    <div className="space-y-5">
      <FieldCard>
        <label htmlFor={langId} className="mb-2 block text-xs font-semibold uppercase tracking-[0.18em] text-fg-muted">
          {t.langSelect}
        </label>
        <select
          id={langId}
          value={local.lang}
          onChange={(e) => update({ lang: e.target.value as Lang })}
          title={t.langSelect}
          className="w-full cursor-pointer rounded-xl border border-line bg-base px-4 py-3 text-sm text-fg focus:border-accent-soft focus:outline-none"
        >
          <option value="zh-CN">简体中文 (Simplified Chinese)</option>
          <option value="zh-TW">繁體中文 (Traditional Chinese)</option>
          <option value="en">English</option>
        </select>
      </FieldCard>

      <FieldCard>
        <label htmlFor={toolsId} className="mb-2 block text-xs font-semibold uppercase tracking-[0.18em] text-fg-muted">
          {t.agentToolProfile}
        </label>
        <select
          id={toolsId}
          value={local.agentToolProfile}
          onChange={(e) => update({ agentToolProfile: e.target.value as 'default' | 'minimal' })}
          title={t.agentToolProfile}
          className="w-full cursor-pointer rounded-xl border border-line bg-base px-4 py-3 text-sm text-fg focus:border-accent-soft focus:outline-none"
        >
          <option value="default">{t.agentToolProfileDefault}</option>
          <option value="minimal">{t.agentToolProfileMinimal}</option>
        </select>
        <p className="mt-2 text-xs leading-relaxed text-fg-muted">{t.agentToolProfileDesc}</p>
        {local.agentToolProfile === 'minimal' && (
          <>
            <div className="mt-3 flex flex-wrap gap-1.5">
              {MINIMAL_AGENT_TOOLS.map((name) => (
                <code key={name} className="rounded-md border border-line bg-base px-2 py-0.5 text-[10px] font-mono text-fg-muted">
                  {name}
                </code>
              ))}
            </div>
            <p className="mt-2 text-xs text-fg-muted">{t.agentToolProfileAppHint}</p>
          </>
        )}
      </FieldCard>

      <div className="space-y-3">
        <div className="px-1">
          <h3 className="text-xs font-semibold uppercase tracking-[0.18em] text-fg-muted">
            {t.experimentalFeatures}
          </h3>
        </div>
        <ToggleField
          checked={local.experimentalCharacters}
          onChange={(checked) => update({ experimentalCharacters: checked })}
          label={t.characters}
          desc={t.experimentalCharactersDesc}
          title={t.experimentalCharactersDesc}
        />
        <ToggleField
          checked={local.experimentalVoice}
          onChange={(checked) => update({ experimentalVoice: checked })}
          label={t.experimentalVoice}
          desc={t.experimentalVoiceDesc}
          title={t.experimentalVoiceDesc}
        />
      </div>

      <SettingsArchivedSessions t={t} currentLang={currentLang} />

      <FieldCard padding="loose">
        <h3 className="mb-3 text-xs font-semibold uppercase tracking-[0.18em] text-fg-muted">
          {t.licenseSection}
        </h3>
        <div className="rounded-xl border border-line bg-base px-4 py-3 max-h-64 overflow-y-auto">
          <div className="text-xs font-semibold text-fg mb-2">{t.licenseTitle}</div>
          <div className="text-xs text-fg-muted mb-3">{t.licenseCopyright}</div>
          <div className="text-[10px] leading-relaxed text-fg-muted whitespace-pre-wrap">{t.licenseText}</div>
          <div className="mt-4 pt-4 border-t border-line">
            <button type="button" onClick={() => setShowLicense(true)} className="rounded-xl border border-accent-soft px-4 py-2 text-xs font-medium text-accent-text transition-colors hover:border-accent hover:bg-accent-soft">
              {currentLang === 'en' ? 'View Third-Party Licenses' : currentLang === 'zh-TW' ? '檢視第三方授權' : '查看第三方许可'}
            </button>
          </div>
        </div>
      </FieldCard>

      {showLicense && <LicenseModal lang={currentLang} onClose={() => setShowLicense(false)} />}
    </div>
  );
}
