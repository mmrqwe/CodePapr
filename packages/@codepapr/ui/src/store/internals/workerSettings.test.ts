import { describe, expect, it } from 'vitest';
import { normalizeSettings } from './settingsNormalizer';
import { resolveMentorProviderRoute, toWorkerAgentSettings } from './workerSettings';

describe('toWorkerAgentSettings: fast profile 凭据映射', () => {
  it('默认档：fast 凭据来自默认 fast profile（deepseek，空 key 回退运行时的主 key）', () => {
    const worker = toWorkerAgentSettings(normalizeSettings({}));
    expect(worker.fastModel).toBe('deepseek-flash');
    expect(worker.fastApiMode).toBe('deepseek');
    expect(worker.fastApiFormat).toBe('openai');
    expect(worker.fastApiKey).toBe('');
    expect(worker.fastBaseURL).toBe('');
  });

  it('fast 槽位换成自定义 profile 后，端点/密钥随槽位一起下发给 worker', () => {
    const base = normalizeSettings({});
    const custom = base.modelProfiles.find((p) => p.id === 'profile-custom')!;
    const settings = normalizeSettings({
      ...base,
      fastProfileId: custom.id,
      modelProfiles: base.modelProfiles.map((p) =>
        p.id === custom.id
          ? { ...p, apiKey: 'sk-fast', baseURL: 'https://fast.example.com/v1' }
          : p
      ),
    });

    const worker = toWorkerAgentSettings(settings);
    expect(worker.fastApiMode).toBe('custom');
    expect(worker.fastApiFormat).toBe('openai');
    expect(worker.fastApiKey).toBe('sk-fast');
    expect(worker.fastBaseURL).toBe('https://fast.example.com/v1');
  });
});

describe('toWorkerAgentSettings: mentor profile 凭据映射', () => {
  it('drops the previous mentor headers when clearing or switching the selected profile', () => {
    const base = normalizeSettings({});
    const [first, second] = base.modelProfiles;
    const settings = normalizeSettings({
      modelProfiles: [
        { ...first, baseURL: 'https://old.invalid', extraHeaders: { 'X-Old': 'fixture' } },
        { ...second, baseURL: 'https://new.invalid' },
      ],
      mentorProfileId: first.id,
    });
    const switched = normalizeSettings({ ...settings, mentorProfileId: second.id });
    expect(toWorkerAgentSettings(switched).mentorBaseURL).toBe('https://new.invalid');
    expect(toWorkerAgentSettings(switched).mentorExtraHeaders).toBeUndefined();
    const restored = normalizeSettings({ ...switched, mentorProfileId: first.id });
    expect(toWorkerAgentSettings(restored).mentorExtraHeaders).toEqual({ 'X-Old': 'fixture' });
    const cleared = normalizeSettings({
      ...restored, modelProfiles: restored.modelProfiles.map(profile => ({ ...profile, extraHeaders: {} })),
    });
    expect(toWorkerAgentSettings(cleared).mentorExtraHeaders).toBeUndefined();
    expect(toWorkerAgentSettings(cleared).extraHeaders).toBeUndefined();
  });

  it('导师槽位为 deepseek profile 时，apiMode/端点/密钥/附加头随槽位下发', () => {
    const base = normalizeSettings({});
    const mentor = base.modelProfiles.find((p) => p.id === 'profile-custom')!;
    const settings = normalizeSettings({
      ...base,
      mentorProfileId: mentor.id,
      modelProfiles: base.modelProfiles.map((p) =>
        p.id === mentor.id
          ? {
              ...p,
              apiMode: 'deepseek',
              apiFormat: 'openai',
              baseURL: '',
              apiKey: 'sk-mentor',
              extraHeaders: { 'X-Mentor': '1' },
            }
          : p
      ),
    });

    const worker = toWorkerAgentSettings(settings);
    expect(worker.mentorEnabled).toBe(base.mentorEnabled);
    expect(worker.mentorApiMode).toBe('deepseek');
    expect(worker.mentorApiFormat).toBe('openai');
    expect(worker.mentorApiKey).toBe('sk-mentor');
    expect(worker.mentorBaseURL).toBe('');
    expect(worker.mentorExtraHeaders).toEqual({ 'X-Mentor': '1' });
  });
});

it('scopes the mentor key and fallback base URL to its own API route', () => {
  const settings = {
    apiMode: 'custom' as const,
    apiFormat: 'openai' as const,
    apiKey: 'primary-fixture',
    baseURL: 'https://primary.example.test/v1/',
    mentorApiMode: 'custom' as const,
    mentorApiFormat: 'openai' as const,
    mentorApiKey: '',
    mentorBaseURL: '',
  };
  expect(resolveMentorProviderRoute(settings)).toMatchObject({
    apiKey: 'primary-fixture',
    baseURL: 'https://primary.example.test/v1',
  });
  expect(resolveMentorProviderRoute({ ...settings, mentorApiFormat: 'claude' })).toMatchObject({
    apiKey: '', baseURL: '', apiFormat: 'claude',
  });
  const different = { ...settings, mentorBaseURL: 'https://primary.example.test/other-tenant' };
  expect(resolveMentorProviderRoute(different)).toMatchObject({
    apiKey: '', baseURL: different.mentorBaseURL,
  });
  expect(resolveMentorProviderRoute({ ...different, mentorApiKey: 'mentor-fixture' })).toMatchObject({
    apiKey: 'mentor-fixture', baseURL: different.mentorBaseURL,
  });
});

it('persists and routes each profile’s request body overrides to its worker slot', () => {
  const base = normalizeSettings({});
  const [primary, fast, mentor] = base.modelProfiles;
  const modelProfiles = [
    { ...primary, requestBodyOverrides: { max_tokens: null, max_completion_tokens: 4096, stream: false } },
    { ...fast, requestBodyOverrides: { temperature: 0.2 } },
    { ...mentor, requestBodyOverrides: { output_config: { effort: 'high' } } },
  ];
  const settings = normalizeSettings(JSON.parse(JSON.stringify({
    modelProfiles,
    primaryProfileId: primary.id,
    fastProfileId: fast.id,
    mentorProfileId: mentor.id,
  })));
  const worker = toWorkerAgentSettings(settings);
  expect(worker.requestBodyOverrides).toEqual({ max_tokens: null, max_completion_tokens: 4096 });
  expect(worker.fastRequestBodyOverrides).toEqual({ temperature: 0.2 });
  expect(worker.mentorRequestBodyOverrides).toEqual({ output_config: { effort: 'high' } });
});
