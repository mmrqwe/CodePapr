import { describe, expect, it } from 'vitest';
import { DEFAULT_LOCAL_BASE_URL, DEFAULT_MAX_TOKENS } from '@codepapr/api';
import { selectContextCompactionModelRoute } from '../../utils/modelRouting';
import { DEFAULT_SETTINGS } from './defaults';
import {
  normalizeSettings, normalizeSettingsUpdate, resolveFastProfile, resolveMentorProfile, resolvePrimaryProfile,
} from './settingsNormalizer';
import { resolveFastProviderRoute, toWorkerAgentSettings } from './workerSettings';
import type { Settings } from './types';

function roundTrip(settings: Settings) {
  return normalizeSettings(JSON.parse(JSON.stringify(normalizeSettingsUpdate(settings, { lang: 'en' }))));
}

describe('upgrading a settings file written before model profiles', () => {
  it('keeps the custom fast model with its own provider before and after an unrelated edit', () => {
    const before = normalizeSettings({
      apiMode: 'custom', apiFormat: 'claude', baseURL: 'https://primary.invalid/v1',
      model: 'planner', apiKey: 'primary', fastModel: 'smaller',
      extraHeaders: { 'X-Project': 'work' },
    });
    for (const state of [before, roundTrip(before)]) {
      expect(resolveFastProfile(state)).toMatchObject({
        model: 'smaller', apiFormat: 'claude', apiMode: 'custom', baseURL: state.baseURL,
      });
      const worker = toWorkerAgentSettings(state);
      expect(worker.fastModel).toBe('smaller');
      expect(resolveFastProviderRoute(worker)).toMatchObject({
        apiMode: 'custom', apiFormat: 'claude', apiKey: 'primary', baseURL: state.baseURL,
        extraHeaders: { 'X-Project': 'work' },
      });
    }
  });

  it('keeps three independent profiles and their own request options', () => {
    const settings = normalizeSettings({
      apiMode: 'custom', apiFormat: 'response', baseURL: 'https://primary.invalid/v1',
      model: 'main', apiKey: 'primary', extraHeaders: { 'X-Team': 'A' },
      fastModel: 'quick', fastApiMode: 'custom', fastApiFormat: 'openai',
      fastApiKey: 'fast', fastBaseURL: 'https://quick.invalid/v1',
      mentorModel: 'senior', mentorApiMode: 'custom', mentorApiFormat: 'claude',
      mentorBaseURL: 'https://mentor.invalid/v1', mentorApiKey: 'mentor',
      requestBodyOverrides: { temperature: 0.4 }, fastRequestBodyOverrides: { top_p: 0.9 },
      mentorRequestBodyOverrides: { temperature: null },
    });
    for (const state of [settings, roundTrip(settings)]) {
      expect(resolvePrimaryProfile(state).requestBodyOverrides).toEqual({ temperature: 0.4 });
      const fast = resolveFastProfile(state);
      expect(fast).toMatchObject({
        model: 'quick', apiMode: 'custom', apiFormat: 'openai', baseURL: 'https://quick.invalid/v1',
        apiKey: 'fast', requestBodyOverrides: { top_p: 0.9 },
      });
      expect(fast.extraHeaders).toBeUndefined();
      expect(resolveMentorProfile(state)).toMatchObject({
        model: 'senior', apiKey: 'mentor', requestBodyOverrides: { temperature: null },
      });
    }
  });

  it('never adopts a cloud default when given a legacy local profile', () => {
    const before = normalizeSettings({ apiMode: 'local', thinkingEnabled: true, thinkingEffort: 'low', model: 'my-model' });
    for (const state of [before, roundTrip(before)]) {
      expect(state).toMatchObject({
        apiMode: 'local', model: 'my-model', apiKey: '', baseURL: DEFAULT_LOCAL_BASE_URL,
        maxTokens: DEFAULT_MAX_TOKENS, thinkingEnabled: true, thinkingEffort: 'low',
      });
      expect(state.fastModelEnabled).toBe(false);
      expect(selectContextCompactionModelRoute(state, 'fast')).toBeNull();
    }
  });

  it.each(['custom', 'local'] as const)('drops obsolete headers and overrides for a restored %s address', apiMode => {
    const before = normalizeSettings({
      apiMode, baseURL: 'https://retired.invalid/v1', model: 'old', apiKey: 'old',
      extraHeaders: { 'X-Team': 'retired' }, requestBodyOverrides: { team: 'old' },
      [apiMode]: { baseURL: 'http://127.0.0.1:5432/v1', model: 'kept', apiKey: '', fastModel: 'small', maxTokens: 4500 },
    });
    for (const state of [before, roundTrip(before)]) {
      expect(state).toMatchObject({ model: 'kept', baseURL: 'http://127.0.0.1:5432/v1', apiKey: '' });
      expect(state.extraHeaders).toBeUndefined();
      expect(resolvePrimaryProfile(state).extraHeaders).toBeUndefined();
      expect(state.requestBodyOverrides).toBeUndefined();
      expect(resolveFastProfile(state).model).toBe('small');
    }
  });

  it('does not assign a primary key or headers to a separate fast address', () => {
    const state = roundTrip(normalizeSettings({
      apiMode: 'custom', apiFormat: 'openai', model: 'm', apiKey: 'fixture', extraHeaders: { 'X-Team': 'A' },
      baseURL: 'https://a.invalid/v1', fastModel: 'f', fastBaseURL: 'https://b.invalid/v1',
    }));
    expect(resolveFastProviderRoute(toWorkerAgentSettings(state))).toEqual({
      apiMode: 'custom', apiFormat: 'openai', baseURL: 'https://b.invalid/v1', apiKey: '', extraHeaders: undefined,
    });
  });

  it('keeps fallback arrays independent even for damaged model lists', () => {
    const damaged = normalizeSettings({ modelProfiles: [null as never] });
    expect(damaged.modelProfiles).not.toBe(DEFAULT_SETTINGS.modelProfiles);
    expect(damaged.modelProfiles[0]).not.toBe(DEFAULT_SETTINGS.modelProfiles[0]);
  });
});

it('reserves all existing IDs before filling in missing or duplicate profile IDs', () => {
  const sample = DEFAULT_SETTINGS.modelProfiles[0];
  const state = normalizeSettings({
    modelProfiles: [
      { ...sample, id: '', model: 'missing' }, { ...sample, id: 'profile-1', model: 'primary' },
      { ...sample, id: ' profile-1 ', model: 'duplicate' }, { ...sample, id: 'profile-3', model: 'third' },
    ],
    primaryProfileId: 'profile-1',
  });
  expect(state.model).toBe('primary');
  expect(state.modelProfiles.map(p => p.id)).toEqual(['profile-1-2', 'profile-1', 'profile-3-2', 'profile-3']);
  expect(roundTrip(state).modelProfiles).toEqual(state.modelProfiles);
});

it('trusts a saved primary context limit while accepting explicit edits and older flat-only values', () => {
  const main = { ...DEFAULT_SETTINGS.modelProfiles[0], maxContextTokens: 180000 };
  const snapshot = { modelProfiles: [main], primaryProfileId: main.id, maxContextTokens: 50000 };
  const state = normalizeSettings(snapshot, 'stored');
  expect(state.maxContextTokens).toBe(180000);
  expect(normalizeSettingsUpdate(state, { maxContextTokens: 220000 }).modelProfiles[0].maxContextTokens).toBe(220000);
  const prior = normalizeSettings({
    ...snapshot, modelProfiles: [{ ...main, maxContextTokens: undefined }],
  }, 'stored');
  expect(prior.modelProfiles[0].maxContextTokens).toBe(50000);
  expect(main.maxContextTokens).toBe(180000);
});

describe('mixed model settings from older backups', () => {
  it.each(['custom', 'local'] as const)('keeps flat %s when only a non-active mode was grouped', apiMode => {
    const baseURL = apiMode === 'local' ? 'http://127.0.0.1:7722/v1' : 'https://saved.invalid/v1';
    const settings = normalizeSettings({
      apiMode, model: 'main', baseURL, apiKey: 'fixture', fastModel: 'small',
      primaryProfileId: 'profile-deepseek', fastProfileId: 'profile-deepseek-fast',
      deepseek: { ...DEFAULT_SETTINGS.deepseek, apiKey: 'unrelated' },
    });
    for (const state of [settings, roundTrip(settings)]) {
      expect(state).toMatchObject({ apiMode, model: 'main', baseURL, apiKey: 'fixture', fastModel: 'small' });
      expect(resolvePrimaryProfile(state)).toMatchObject({ apiMode, baseURL, apiKey: 'fixture', model: 'main' });
      expect(resolveFastProfile(state)).toMatchObject({ apiMode, baseURL, model: 'small' });
    }
  });

  it('keeps an independently addressed fast slot omitted from a matching old per-mode group', () => {
    const custom = { model: 'main', baseURL: 'https://main.invalid/v1', apiKey: 'main-key' };
    const before = normalizeSettings({
      apiMode: 'custom', baseURL: custom.baseURL + '/', custom: custom as Settings['custom'],
      fastModel: 'quick', fastBaseURL: 'https://quick.invalid/v1', fastApiKey: 'fast-key',
    });
    expect(resolveFastProfile(roundTrip(before))).toMatchObject({
      model: 'quick', baseURL: 'https://quick.invalid/v1', apiKey: 'fast-key',
    });
  });

  it('does not revive a deliberately cleared fast slot from a stale flat value', () => {
    const custom = { ...DEFAULT_SETTINGS.custom, model: 'main', baseURL: 'https://first.invalid/v1', fastModel: '' };
    const state = normalizeSettings({
      apiMode: 'custom', custom, baseURL: custom.baseURL, fastBaseURL: 'https://retired.invalid/v1', fastModel: 'old',
    });
    expect(state.fastModelEnabled).toBe(false);
    expect(state.modelProfiles.find(p => p.model === 'old')).toBeUndefined();
  });

  it.each([undefined, 'not-in-the-pool'])('does not pick a separate provider from a role-like name for slot %s', id => {
    const custom = DEFAULT_SETTINGS.modelProfiles.find(p => p.apiMode === 'custom')!;
    const settings = normalizeSettings({
      modelProfiles: [
        { ...custom, id: 'other', name: 'Fast Mentor', baseURL: 'https://other.invalid/v1', apiKey: 'other' },
        { ...custom, id: 'main', name: 'Primary', baseURL: 'https://selected.invalid/v1', apiKey: 'current' },
      ],
      primaryProfileId: 'main', fastProfileId: id, mentorProfileId: id,
    });
    for (const state of [settings, roundTrip(settings)]) {
      expect(state).toMatchObject({ fastProfileId: 'main', mentorProfileId: 'main', fastModelEnabled: false });
      expect(resolveFastProfile(state).apiKey).toBe('current');
      expect(resolveMentorProfile(state).apiKey).toBe('current');
    }
    const optedIn = normalizeSettingsUpdate(settings, { fastModelEnabled: true, mentorEnabled: true });
    expect(optedIn).toMatchObject({ fastModelEnabled: true, mentorEnabled: true, fastProfileId: 'main', mentorProfileId: 'main' });
  });
});

describe('legacy endpoint consent and inactive credentials', () => {
  it('distinguishes a flat custom gateway from an explicit legacy DeepSeek provider', () => {
    const flat = { baseURL: 'https://gateway.invalid/v1', apiKey: 'custom', model: 'old' };
    const custom = normalizeSettings(flat);
    expect(roundTrip(custom)).toMatchObject({ ...flat, apiMode: 'custom', fastModelEnabled: false });
    const review = normalizeSettings({ ...flat, provider: 'deepseek' });
    expect(review.apiKey).toBe('');
    expect(review.modelProfiles.some(item => item.baseURL === flat.baseURL && item.apiKey === flat.apiKey)).toBe(true);
  });

  it.each(['https://api.deepseek.com', 'https://api.deepseek.com:443/v1/'])('keeps the official address %s', baseURL => {
    const state = normalizeSettings({ apiMode: 'deepseek', baseURL, apiKey: 'official', extraHeaders: { 'X-Team': 'a' } });
    expect(state).toMatchObject({
      apiKey: 'official', baseURL: '', apiMode: 'deepseek', fastModelEnabled: true, extraHeaders: { 'X-Team': 'a' },
    });
    expect(normalizeSettings({ apiMode: 'deepseek', baseURL, fastModel: '' }).fastModelEnabled).toBe(false);
  });

  it.each(['https://gateway.invalid/v1', 'https://api.deepseek.com:8443/v1'])(
    'preserves a legacy non-official address %s without choosing an endpoint on behalf of the user', baseURL => {
      const migrated = normalizeSettings({
        lang: 'en', apiMode: 'deepseek', apiKey: 'preserved', model: 'old', baseURL,
        extraHeaders: { 'X-Team': 'old' }, requestBodyOverrides: { project: 1 },
        local: { ...DEFAULT_SETTINGS.local, apiKey: 'other' },
      }, 'stored');
      for (const state of [migrated, roundTrip(migrated)]) {
        expect(state).toMatchObject({ apiKey: '', fastApiKey: '', baseURL: '', apiMode: 'deepseek' });
        expect(state.extraHeaders).toBeUndefined();
        expect(state.requestBodyOverrides).toBeUndefined();
        const red = state.modelProfiles.filter(p => p.baseURL === baseURL);
        expect(red).toHaveLength(1);
        expect(red[0]).toMatchObject({
          apiMode: 'custom', apiKey: 'preserved', model: 'old', name: expect.stringMatching(/review/i),
          extraHeaders: { 'X-Team': 'old' }, requestBodyOverrides: { project: 1 },
        });
        expect(state.local.apiKey).toBe('other');
        const confirmed = normalizeSettingsUpdate(state, { primaryProfileId: red[0].id });
        expect(confirmed).toMatchObject({ apiMode: 'custom', baseURL, apiKey: 'preserved', model: 'old', fastModelEnabled: false });
      }
    },
  );

  it('uses the selected primary for its mode and forgets an explicitly removed mode', () => {
    const main = { ...DEFAULT_SETTINGS.modelProfiles[2], id: 'main', apiKey: 'current', model: 'main', maxTokens: 8192 };
    const retiring = { ...DEFAULT_SETTINGS.modelProfiles[3], id: 'old', apiMode: 'local' as const, apiKey: 'retired' };
    const base = normalizeSettings({
      primaryProfileId: 'main', modelProfiles: [{ ...main, id: 'other', model: 'other', apiKey: 'other' }, main, retiring],
    });
    expect(base.custom).toMatchObject({ apiKey: 'current', model: 'main', maxTokens: 8192 });
    expect(base.local.apiKey).toBe('retired');
    const state = normalizeSettingsUpdate(base, { modelProfiles: base.modelProfiles.slice(0, 2) });
    expect(roundTrip(state).local.apiKey).toBe('');
  });
});
