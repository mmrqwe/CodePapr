import { describe, expect, expectTypeOf, it } from 'vitest';
import { getTranslation, I18N_DICTS, normalizeLang, type Lang } from './i18n';

const languages: Lang[] = ['zh-CN', 'zh-TW', 'en'];
type Messages = Record<string, string>;
const sections = import.meta.glob<Record<Lang, Messages>>('./i18n/*.ts', { eager: true, import: 'default' });

// Callers replace both {name} and {{name}} literally. Keep delimiters, repeated
// tokens, command arguments and real line breaks intact, regardless of order.
function tokens(text: string) {
  return (text.match(/\{\{\w+\}\}|\{\w+\}|\$(?:ARGUMENTS|\d+)|\n/g) ?? []).sort();
}

describe('desktop translations', () => {
  it('exports every module exactly once in all supported languages', () => {
    expectTypeOf<keyof ReturnType<typeof getTranslation>>().not.toEqualTypeOf<string>();
    const owners = new Map<string, string>();
    expect(Object.keys(I18N_DICTS).sort()).toEqual([...languages].sort());
    for (const [file, section] of Object.entries(sections)) {
      expect(Object.keys(section).sort(), file).toEqual([...languages].sort());
      const keys = Object.keys(section['zh-CN']).sort();
      expect(keys.length, file).toBeGreaterThan(0);
      for (const lang of languages) {
        expect(Object.keys(section[lang]).sort(), `${file} ${lang}`).toEqual(keys);
      }
      for (const key of keys) {
        if (owners.has(key)) throw new Error(`${key} belongs to both ${owners.get(key)} and ${file}`);
        owners.set(key, file);
      }
    }
    for (const lang of languages) {
      const actual = getTranslation(lang);
      expect(actual).toBe(I18N_DICTS[lang]);
      expect(actual).toEqual(Object.assign({}, ...Object.values(sections).map(section => section[lang])));
    }
  });

  it.each(languages)('keeps placeholders and escapes valid in %s', (lang) => {
    const labels: Messages = getTranslation(lang);
    const errors: string[] = [];
    for (const [key, base] of Object.entries(getTranslation('zh-CN'))) {
      const value = labels[key];
      if (!value?.trim()) { errors.push(`${key}: empty`); continue; }
      if (/[{}]/.test(value.replace(/\{\{\w+\}\}|\{\w+\}/g, ''))) errors.push(`${key}: mismatched braces`);
      if (/\\[nrt]|\r|\uFFFD/.test(value)) errors.push(`${key}: bad encoding or escape`);
      if (lang === 'en' && /\p{Script=Han}/u.test(value)) errors.push(`${key}: untranslated Chinese`);
      if (tokens(base).join('|') !== tokens(value).join('|')) errors.push(`${key}: expected ${tokens(base)}, got ${tokens(value)}`);
    }
    expect(errors).toEqual([]);
  });

  it.each(languages)('retains working keyboard commands and localized navigation in %s', (lang) => {
    const t = getTranslation(lang);
    expect(t.chatPlaceholderConfigured).toMatch(/\bEnter\b/);
    expect(t.chatPlaceholderConfigured).toContain('Shift+Enter');
    expect(t.chatPlaceholderConfigured).toContain('/help');
    expect(t.chatPlaceholderUnconfigured).toContain('/help');
    expect(t.searchKeyboardHint).toMatch(/↑↓.*Enter.*Esc/);
    expect(t.commandHelpHelp).toContain('/commands');
    expect(t.commandHelpUndo).toContain('/undo');
    expect(t.commandHelpCompact).toContain('/compact');
    if (lang === 'zh-TW') {
      const shell = sections['./i18n/shell.ts'][lang];
      expect(Object.values(shell).join(' ')).not.toMatch(/[设选关闭语项夹载览进应务检发误开删储请体间档级对话栏寻页号权记显时确过变会]/u);
    }
  });

  it('uses the same synchronous fallback for malformed stored locales and missing settings', () => {
    for (const lang of [undefined, null, '', 'de', '__proto__', 'toString']) {
      expect(normalizeLang(lang)).toBe('zh-CN');
      expect(getTranslation(lang as Lang)).toBe(I18N_DICTS['zh-CN']);
    }
  });
});
