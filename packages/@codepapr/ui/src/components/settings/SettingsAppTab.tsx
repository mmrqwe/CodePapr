import type { PaprAppSettings } from '@codepapr/types';
import { AppPermissionsTab } from '../AppPermissionsTab';
import { SettingsPluginsSection } from './SettingsPluginsSection';
import { getTranslation, type Lang } from '../../utils/i18n';

interface SettingsAppTabProps {
  currentLang: Lang;
  value: PaprAppSettings | null;
  onChange: (settings: PaprAppSettings) => void;
  loadError: string;
  onOpenAppMarket?: () => void;
}

export function SettingsAppTab({
  currentLang,
  value,
  onChange,
  loadError,
  onOpenAppMarket,
}: SettingsAppTabProps) {
  const t = getTranslation(currentLang);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-raised p-4">
        <div className="flex min-w-0 flex-1 basis-60 items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent-bg text-xl text-accent-text">
            ▦
          </div>
          <div>
            <div className="text-xs font-semibold text-fg">{t.settingsAppMarketTitle}</div>
            <p className="mt-0.5 text-[11px] leading-relaxed text-fg-muted">
              {t.settingsAppMarketDesc}
            </p>
          </div>
        </div>
        {onOpenAppMarket && (
          <button
            type="button"
            onClick={onOpenAppMarket}
            className="rounded-lg border border-line bg-accent-bg px-3.5 py-2 text-xs font-semibold text-accent-text hover:border-line-strong hover:text-fg"
          >
            {t.settingsAppBrowseMarket}
          </button>
        )}
      </div>

      <SettingsPluginsSection lang={currentLang} />
      <AppPermissionsTab
        lang={currentLang}
        value={value}
        onChange={onChange}
        loadError={loadError}
      />
    </div>
  );
}
