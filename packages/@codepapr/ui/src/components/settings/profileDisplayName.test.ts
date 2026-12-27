import { expect, it } from 'vitest';
import { getTranslation, normalizeLang, type Lang } from '../../utils/i18n';
import { normalizeSettings } from '../../store/internals/settingsNormalizer';
import { profileDisplayName } from './profileDisplayName';

it('uses the chosen language only for the original built-in display names', () => {
  const { modelProfiles } = normalizeSettings({ mentorModel: 'mentor-fixture' });
  expect(modelProfiles.map((profile) => profileDisplayName(profile, 'en'))).toEqual([
    'DeepSeek Official', 'DeepSeek Flash (Fast)', 'Custom API', 'Local Model', 'Mentor Model',
  ]);
  expect(modelProfiles.map((profile) => profileDisplayName(profile, 'zh-TW'))).toEqual([
    'DeepSeek 官方', 'DeepSeek Flash (快速)', '自定義 API (Custom)', '本地模型 (Local)', '導師模型 (Mentor)',
  ]);
  expect(modelProfiles.map((profile) => profileDisplayName(profile, 'zh-CN'))).toEqual(
    modelProfiles.map((profile) => profile.name),
  );
});

it.each([
  ['profile-deepseek', '研发组 · 主模型'],
  ['profile-deepseek-fast', 'DeepSeek 官方'],
  ['imported', 'DeepSeek Flash (快速)'],
  ['profile-custom', 'Custom API (用户)'],
  ['profile-local', '本地模型 (Local) · 自定义'],
  ['toString', '自定义 API (Custom)'],
])('does not translate a custom profile %s with name %s', (id, name) => {
  for (const lang of ['en', 'zh-TW', 'zh-CN'] as const) {
    expect(profileDisplayName({ id, name }, lang)).toBe(name);
  }
});

it.each([undefined, null, '', 'en-US', 'toString', '__proto__', 'constructor', 1])(
  'falls back safely for an unsupported saved language %j', (input) => {
    expect(normalizeLang(input)).toBe('zh-CN');
    expect(getTranslation(input as Lang)).toBe(getTranslation('zh-CN'));
    expect(normalizeSettings({ lang: input as Lang }).lang).toBe('zh-CN');
  },
);
