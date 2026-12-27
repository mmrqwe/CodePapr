import type { CharacterProfile, VoiceConfig } from '../../utils/characterTypes';
import type { getTranslation } from '../../utils/i18n';

export const DEFAULT_REFERENCE_LANG = 'all_zh';
export const VOICE_LANGUAGE_SELECT_CLASS = 'cursor-pointer rounded border border-line bg-base px-1.5 py-0.5 text-[10px] text-fg focus:border-accent focus:outline-none';

export interface VoiceFields {
  editing: CharacterProfile;
  t: ReturnType<typeof getTranslation>;
  updateVoiceField: (patch: Partial<VoiceConfig>) => void;
}
