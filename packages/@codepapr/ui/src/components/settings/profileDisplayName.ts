import type { ModelProfile } from '../../store/agentStore';
import { DEFAULT_MODEL_PROFILES } from '../../store/internals/defaults';
import { getTranslation, type Lang } from '../../utils/i18n';

const originalNames = new Map(DEFAULT_MODEL_PROFILES.map(({ id, name }) => [id, name]));
// 旧版按需合成的配置不在新安装的默认池中。
originalNames.set('profile-fast', '快速模型 (Fast)');
originalNames.set('profile-mentor', '导师模型 (Mentor)');

export function hasDefaultProfileName(profile: Pick<ModelProfile, 'id' | 'name'>): boolean {
  return originalNames.get(profile.id) === profile.name;
}

/** Translate only a built-in profile with its original name. Never rewrite the saved profile. */
export function profileDisplayName(profile: Pick<ModelProfile, 'id' | 'name'>, lang: Lang): string {
  const { id, name } = profile;
  if (!hasDefaultProfileName(profile)) return name;
  switch (id) {
    case 'profile-deepseek': return getTranslation(lang).deepseekOfficial;
    case 'profile-deepseek-fast': return lang === 'en' ? 'DeepSeek Flash (Fast)' : name;
    case 'profile-custom': return lang === 'en' ? 'Custom API' : lang === 'zh-TW' ? '自定義 API (Custom)' : name;
    case 'profile-local': return lang === 'en' ? 'Local Model' : name;
    case 'profile-fast': return getTranslation(lang).fastModelSlot;
    case 'profile-mentor': return getTranslation(lang).mentorModelSlot;
    default: return name;
  }
}
