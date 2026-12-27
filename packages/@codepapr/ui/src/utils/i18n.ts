import shell from './i18n/shell';
import conversation from './i18n/conversation';
import insights from './i18n/insights';
import workspace from './i18n/workspace';
import apps from './i18n/apps';
import characters from './i18n/characters';
import models from './i18n/models';
import settings from './i18n/settings';

export type Lang = 'zh-CN' | 'zh-TW' | 'en';

const sections = [shell, conversation, insights, workspace, apps, characters, models, settings];
// The contract test verifies every locale. Derive one key set here so TypeScript
// doesn't expand all possible combinations of sections and languages.
type SectionKeys<T> = T extends unknown ? keyof T : never;
type Messages = Record<SectionKeys<typeof sections[number]['en']>, string>;

function messages(lang: Lang): Messages {
  return Object.assign({}, ...sections.map(section => section[lang]));
}

export const I18N_DICTS = {
  'zh-CN': messages('zh-CN'),
  'zh-TW': messages('zh-TW'),
  en: messages('en'),
};

export function normalizeLang(lang: unknown): Lang {
  return lang === 'en' || lang === 'zh-TW' ? lang : 'zh-CN';
}

export function getTranslation(lang?: Lang) {
  return I18N_DICTS[normalizeLang(lang)];
}
