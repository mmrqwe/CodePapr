import { expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../store/internals/defaults';
import { mergeSettings } from './settingsMerge';

it.each(['fast', 'mentor'] as const)('keeps %s model selection and activation together on concurrent edits', role => {
  const field = role === 'fast' ? 'fastModelEnabled' : 'mentorEnabled';
  const slot = role === 'fast' ? 'fastProfileId' : 'mentorProfileId';
  const base = { ...DEFAULT_SETTINGS, [field]: false };
  const activated = { ...base, [field]: true, lang: 'en' as const };
  const reassigned = { ...base, [slot]: 'profile-local', experimentalVoice: true };
  for (const [desired, latest] of [[activated, reassigned], [reassigned, activated]] as const) {
    const result = mergeSettings(base, desired, latest);
    expect(result.conflicts).toEqual(['modelProfiles']);
    expect(result.mine).toMatchObject({ [slot]: desired[slot], [field]: desired[field] });
    expect(result.theirs).toMatchObject({ [slot]: latest[slot], [field]: latest[field] });
    for (const merged of [result.mine, result.theirs]) {
      expect(merged).toMatchObject({ lang: 'en', experimentalVoice: true });
    }
  }
});
