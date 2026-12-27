import type { claudeProfileOptions } from '@codepapr/api';
import type { ModelProfile, Settings } from '../../store/agentStore';
import type { Lang } from '../../utils/i18n';
import { getTranslation } from '../../utils/i18n';

export type SettingsTab = 'general' | 'appearance' | 'llm' | 'search' | 'mcp' | 'mentor' | 'advanced' | 'lsp' | 'app';

export type Translation = ReturnType<typeof getTranslation>;

export interface ProfileFieldProps {
  draft: ModelProfile;
  update: (patch: Partial<ModelProfile>) => void;
  t: Translation;
  currentLang: Lang;
  claude?: ReturnType<typeof claudeProfileOptions>;
}

export interface SettingsTabProps {
  local: Settings;
  update: (partial: Partial<Settings>) => void;
  t: Translation;
  currentLang: Lang;
}
