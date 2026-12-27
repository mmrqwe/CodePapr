import { describe, expect, it, vi } from 'vitest';
import { ResponseProvider } from '@codepapr/api';
import {
  createDefaultProfile,
  findProfileById,
  normalizeSettings,
  resolveFastProfile,
  resolveMentorProfile,
  resolvePrimaryProfile,
  resolveThinkingPayload,
} from './settingsNormalizer';
import { CORE_TOKEN_KEYS } from '../../theme/themeEngine';
import { buildPrimaryModelRoute } from '../../utils/modelRouting';
import type { CustomThemeRecord } from '../../theme/types';
import type { ModelProfile, Settings } from './types';

/** 旧版本 Settings 输入（含已废弃的 theme 字段）。 */
type LegacySettingsInput = Partial<Settings> & { theme?: string | null };

it('保留 Goal 轮数设置并清除旧执行时限', () => {
  expect(normalizeSettings().goalMaxIterations).toBe(20);
  const result = normalizeSettings({ goalMaxIterations: 3, goalMaxWallClockMs: 1_800_000 });
  expect(result.goalMaxIterations).toBe(3);
  expect(result).not.toHaveProperty('goalMaxWallClockMs');
});

describe('normalizeSettings mentor 字段防御', () => {
  // 回归 #22：mentor 三字段此前用 `?? default` + .trim()，非字符串的损坏
  // 持久化值（数字/对象/null 以外的类型）会让 .trim() 抛 TypeError，
  // 而 normalizeSettings 在每次 sendMessage 时都会执行。
  it('corrupted non-string mentor fields fall back to defaults instead of throwing', () => {
    const result = normalizeSettings({
      mentorModel: 123 as unknown as string,
      mentorBaseURL: { evil: true } as unknown as string,
      mentorApiKey: 42 as unknown as string,
    });
    expect(result.mentorModel).toBe('');
    expect(result.mentorBaseURL).toBe('');
    expect(result.mentorApiKey).toBe('');
  });

  it('string mentor fields are trimmed', () => {
    const result = normalizeSettings({
      mentorModel: '  gpt-4o  ',
      mentorBaseURL: '  https://api.example.com/  ',
      mentorApiKey: '  sk-test  ',
    });
    expect(result.mentorModel).toBe('gpt-4o');
    expect(result.mentorBaseURL).toBe('https://api.example.com/');
    expect(result.mentorApiKey).toBe('sk-test');
  });

  it('prompt fields also survive non-string corruption', () => {
    const result = normalizeSettings({
      explorePrompt: 123 as unknown as string,
      scoutPrompt: null as unknown as string,
      mentorPrompt: { x: 1 } as unknown as string,
    });
    expect(result.explorePrompt).toBe('');
    expect(result.scoutPrompt).toBe('');
    expect(result.mentorPrompt).toBe('');
  });
});

describe('normalizeSettings thinking 强度字段', () => {
  it('任意非空字符串 effort 原样保留（第三方端点取值各异）', () => {
    const result = normalizeSettings({ thinkingEffort: 'xhigh' });
    expect(result.thinkingEffort).toBe('xhigh');
  });

  it('旧持久化值 high/max 依然有效', () => {
    expect(normalizeSettings({ thinkingEffort: 'high' }).thinkingEffort).toBe('high');
    expect(normalizeSettings({ thinkingEffort: 'max' }).thinkingEffort).toBe('max');
  });

  it('空/损坏的 effort 回退默认值', () => {
    expect(normalizeSettings({ thinkingEffort: '' }).thinkingEffort).toBe('max');
    expect(normalizeSettings({ thinkingEffort: 42 as unknown as string }).thinkingEffort).toBe('max');
  });

  it('budget 非法值回退默认，合法值取整', () => {
    expect(normalizeSettings({ thinkingBudgetTokens: 8000 }).thinkingBudgetTokens).toBe(8000);
    expect(normalizeSettings({ thinkingBudgetTokens: 8123.7 }).thinkingBudgetTokens).toBe(8123);
    expect(
      normalizeSettings({ thinkingBudgetTokens: 'x' as unknown as number }).thinkingBudgetTokens
    ).toBe(4096);
  });

  it('mentor 强度字段独立归一化', () => {
    const result = normalizeSettings({
      mentorThinkingEffort: '  medium  ',
      mentorThinkingBudgetTokens: 6000,
    });
    expect(result.mentorThinkingEffort).toBe('medium');
    expect(result.mentorThinkingBudgetTokens).toBe(6000);
    expect(normalizeSettings({ mentorThinkingEffort: '' }).mentorThinkingEffort).toBe('');
  });
});

describe('normalizeSettings 主题字段防御', () => {
  it('lightTheme/darkTheme 只接受内置或已校验的自定义主题', () => {
    const base = normalizeSettings({} as Partial<Settings>);
    expect(base.lightTheme).toBe('paper-light');
    expect(base.darkTheme).toBe('paper-dark');
    expect(base.followSystem).toBe(true);

    const withThemes = normalizeSettings({
      lightTheme: 'solarized-light',
      darkTheme: 'nord',
    } as Partial<Settings>);
    expect(withThemes.lightTheme).toBe('solarized-light');
    expect(withThemes.darkTheme).toBe('nord');

    const invalid = normalizeSettings({
      lightTheme: 'bogus',
      darkTheme: 'bogus',
    } as Partial<Settings>);
    expect(invalid.lightTheme).toBe('paper-light');
    expect(invalid.darkTheme).toBe('paper-dark');
  });

  it('自定义主题 id 仅在记录通过校验时可用于槽位', () => {
    const valid: CustomThemeRecord = {
      name: 'M',
      mode: 'dark',
      tokens: Object.fromEntries(CORE_TOKEN_KEYS.map((k) => [k, '#111'])),
    };
    const settings = normalizeSettings({
      darkTheme: 'custom-1',
      customThemes: { 'custom-1': valid },
    } as Partial<Settings>);
    expect(settings.darkTheme).toBe('custom-1');

    const missing = normalizeSettings({
      darkTheme: 'custom-1',
      customThemes: {},
    } as Partial<Settings>);
    expect(missing.darkTheme).toBe('paper-dark');
  });

  it('非法自定义主题记录被丢弃，不阻塞设置加载', () => {
    const settings = normalizeSettings({
      customThemes: {
        'ok-theme': {
          name: 'OK',
          mode: 'dark',
          tokens: Object.fromEntries(CORE_TOKEN_KEYS.map((k) => [k, '#111'])),
        },
        'bad-theme': { name: 'Bad', mode: 'blue' as unknown as 'light', tokens: {} },
      },
    } as unknown as Partial<Settings>);
    expect(Object.keys(settings.customThemes)).toEqual(['ok-theme']);
  });

  it('旧版单一 theme 字段迁移到浅/深槽位', () => {
    // 旧字段 = 深色主题 → 落入 darkTheme，转手动模式
    const dark = normalizeSettings({ theme: 'nord' } as LegacySettingsInput);
    expect(dark.darkTheme).toBe('nord');
    expect(dark.lightTheme).toBe('paper-light');
    expect(dark.followSystem).toBe(false);
    expect(dark.themeMode).toBe('dark');

    // 旧字段 = 浅色主题
    const light = normalizeSettings({ theme: 'solarized-light' } as LegacySettingsInput);
    expect(light.lightTheme).toBe('solarized-light');
    expect(light.darkTheme).toBe('paper-dark');
    expect(light.followSystem).toBe(false);
    expect(light.themeMode).toBe('light');

    // 旧字段 = null → 跟随系统
    const follow = normalizeSettings({ theme: null } as LegacySettingsInput);
    expect(follow.followSystem).toBe(true);
    expect(follow.lightTheme).toBe('paper-light');
    expect(follow.darkTheme).toBe('paper-dark');
  });

  it('themeMode/followSystem 非法值回退默认', () => {
    const settings = normalizeSettings({
      followSystem: 'yes' as unknown as boolean,
      themeMode: 'blue' as unknown as 'light',
    } as Partial<Settings>);
    expect(settings.followSystem).toBe(true);
    expect(settings.themeMode).toBe('light');
    expect(normalizeSettings({ themeMode: 'dark' } as Partial<Settings>).themeMode).toBe('dark');
  });

  it('accent 仅接受 #rgb / #rrggbb', () => {
    expect(normalizeSettings({ accent: '#ff0000' } as Partial<Settings>).accent).toBe('#ff0000');
    expect(normalizeSettings({ accent: '#f00' } as Partial<Settings>).accent).toBe('#f00');
    expect(normalizeSettings({ accent: 'red' } as Partial<Settings>).accent).toBeNull();
    expect(normalizeSettings({ accent: 123 as unknown as string } as Partial<Settings>).accent).toBeNull();
    expect(normalizeSettings({} as Partial<Settings>).accent).toBeNull();
  });
});

describe('normalizeSettings 实验性功能', () => {
  it('角色和语音默认关闭，仅接受布尔值', () => {
    const defaults = normalizeSettings({});
    expect(defaults.experimentalCharacters).toBe(false);
    expect(defaults.experimentalVoice).toBe(false);

    expect(normalizeSettings({ experimentalCharacters: true }).experimentalCharacters).toBe(true);
    expect(normalizeSettings({ experimentalVoice: true }).experimentalVoice).toBe(true);
    expect(
      normalizeSettings({ experimentalCharacters: 'yes' as unknown as boolean }).experimentalCharacters
    ).toBe(false);
  });
});

describe('normalizeSettings Agent 工具面', () => {
  it('默认 default；仅接受 default/minimal；非法值回退默认（重启持久化）', () => {
    expect(normalizeSettings({}).agentToolProfile).toBe('default');
    expect(normalizeSettings({ agentToolProfile: 'minimal' }).agentToolProfile).toBe('minimal');
    expect(normalizeSettings({ agentToolProfile: 'default' }).agentToolProfile).toBe('default');
    expect(normalizeSettings({ agentToolProfile: 'sandbox' as never }).agentToolProfile).toBe('default');
    expect(normalizeSettings({ agentToolProfile: 7 as never }).agentToolProfile).toBe('default');
  });
});

describe('normalizeSettings LSP families', () => {
  it('defaults to all families enabled', () => {
    expect(normalizeSettings({}).lspDisabledFamilies).toEqual([]);
  });

  it('keeps known disabled families and drops unknown ids', () => {
    expect(normalizeSettings({ lspDisabledFamilies: ['rust', 'nope', 'java'] }).lspDisabledFamilies).toEqual([
      'rust',
      'java',
    ]);
  });
});

describe('ModelProfile 与 Slot 角色分配机制', () => {
  it('createDefaultProfile 创建具有合理默认值的配置对象', () => {
    const deepseekProf = createDefaultProfile('My DeepSeek', 'deepseek');
    expect(deepseekProf.name).toBe('My DeepSeek');
    expect(deepseekProf.apiMode).toBe('deepseek');
    expect(deepseekProf.apiFormat).toBe('openai');
    expect(deepseekProf.model).toBe('deepseek-v4-pro');
    expect(deepseekProf.thinkingEnabled).toBe(true);
    expect(deepseekProf.thinkingPayload).toBe('thinking');
    expect(deepseekProf.id).toMatch(/^profile-/);

    const customProf = createDefaultProfile('My Custom', 'custom');
    expect(customProf.apiMode).toBe('custom');
    expect(customProf.model).toBe('gpt-4o');
    expect(customProf.thinkingPayload).toBe('reasoning');

    const localProf = createDefaultProfile('My Local', 'local');
    expect(localProf.apiMode).toBe('local');
    expect(localProf.baseURL).toBe('http://127.0.0.1:8080/v1');
    expect(localProf.thinkingPayload).toBe('reasoning');
  });

  it('空设置默认生成预设模型配置池，并正确绑定 primary, fast, mentor 插槽', () => {
    const settings = normalizeSettings({});
    expect(settings.modelProfiles.length).toBeGreaterThanOrEqual(4);
    expect(settings.primaryProfileId).toBe('profile-deepseek');
    expect(settings.fastProfileId).toBe('profile-deepseek-fast');
    expect(settings.mentorProfileId).toBe('profile-custom');

    const primary = resolvePrimaryProfile(settings);
    const fast = resolveFastProfile(settings);
    const mentor = resolveMentorProfile(settings);

    expect(primary.id).toBe('profile-deepseek');
    expect(fast.id).toBe('profile-deepseek-fast');
    expect(mentor.id).toBe('profile-custom');
    expect(settings.thinkingPayload).toBe('thinking');
    expect(settings.mentorThinkingPayload).toBe('reasoning');
  });

  it('thinkingPayload 缺省按 apiMode 回填，显式值保留', () => {
    expect(resolveThinkingPayload(undefined, 'deepseek')).toBe('thinking');
    expect(resolveThinkingPayload(undefined, 'custom')).toBe('reasoning');
    expect(resolveThinkingPayload('both', 'deepseek')).toBe('both');

    const settings = normalizeSettings({
      modelProfiles: [
        {
          id: 'prof-ark',
          name: 'Ark',
          apiMode: 'custom',
          apiFormat: 'response',
          baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
          apiKey: 'sk-ark',
          model: 'doubao-1.5-pro-32k',
          maxTokens: 32000,
          thinkingEnabled: true,
          thinkingPayload: 'both',
        },
      ],
      primaryProfileId: 'prof-ark',
    });
    expect(settings.thinkingPayload).toBe('both');
    expect(settings.modelProfiles[0]?.thinkingPayload).toBe('both');

    const legacy = normalizeSettings({
      modelProfiles: [
        {
          id: 'prof-legacy',
          name: 'Legacy Custom',
          apiMode: 'custom',
          apiFormat: 'openai',
          baseURL: 'https://relay.example.com/v1',
          apiKey: 'sk',
          model: 'gpt-4o',
          maxTokens: 8000,
        },
      ],
      primaryProfileId: 'prof-legacy',
    });
    expect(legacy.thinkingPayload).toBe('reasoning');
    expect(legacy.modelProfiles[0]?.thinkingPayload).toBe('reasoning');
  });

  it('从 legacy 平铺设置合成配置池并保留 API 密钥与端点', () => {
    const settings = normalizeSettings({
      apiMode: 'custom',
      apiFormat: 'claude',
      baseURL: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant-123',
      model: 'claude-3-7-sonnet',
      fastModel: 'claude-3-5-haiku',
      mentorModel: 'claude-opus',
      mentorApiKey: 'sk-mentor-key',
      mentorBaseURL: 'https://api.mentor.com/v1',
      mentorApiFormat: 'openai',
    });

    expect(settings.model).toBe('claude-3-7-sonnet');
    expect(settings.apiKey).toBe('sk-ant-123');
    expect(settings.baseURL).toBe('https://api.anthropic.com/v1');
    expect(settings.apiFormat).toBe('claude');

    // 检查是否有生成的 profile-mentor
    const mentorProf = findProfileById(settings, 'profile-mentor');
    expect(mentorProf).toBeDefined();
    expect(mentorProf?.model).toBe('claude-opus');
    expect(mentorProf?.apiKey).toBe('sk-mentor-key');
    expect(mentorProf?.baseURL).toBe('https://api.mentor.com/v1');
  });

  it('用户自定义配置池生效，且切换 primaryProfileId 时自动同步平铺字段', () => {
    const customProfiles: ModelProfile[] = [
      {
        id: 'prof-openai-o3',
        name: 'OpenAI o3-mini',
        apiMode: 'custom',
        apiFormat: 'openai',
        baseURL: 'https://api.openai.com/v1',
        apiKey: 'sk-proj-o3',
        model: 'o3-mini',
        maxTokens: 32000,
        thinkingEnabled: true,
        thinkingEffort: 'medium',
      },
      {
        id: 'prof-qwen-turbo',
        name: 'Qwen Turbo',
        apiMode: 'custom',
        apiFormat: 'openai',
        baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: 'sk-dash-xxx',
        model: 'qwen-turbo-latest',
        maxTokens: 16000,
      },
      {
        id: 'prof-claude-mentor',
        name: 'Claude Mentor',
        apiMode: 'custom',
        apiFormat: 'claude',
        baseURL: 'https://api.anthropic.com/v1',
        apiKey: 'sk-ant-mentor',
        model: 'claude-3-7-sonnet-20250219',
        maxTokens: 64000,
        thinkingEnabled: true,
        thinkingBudgetTokens: 8192,
      },
    ];

    const settings = normalizeSettings({
      modelProfiles: customProfiles,
      primaryProfileId: 'prof-openai-o3',
      fastProfileId: 'prof-qwen-turbo',
      mentorProfileId: 'prof-claude-mentor',
    });

    expect(settings.modelProfiles.length).toBe(3);
    expect(settings.model).toBe('o3-mini');
    expect(settings.apiKey).toBe('sk-proj-o3');
    expect(settings.baseURL).toBe('https://api.openai.com/v1');
    expect(settings.thinkingEnabled).toBe(true);
    expect(settings.thinkingEffort).toBe('medium');
    expect(settings.thinkingPayload).toBe('reasoning');

    expect(settings.fastModel).toBe('qwen-turbo-latest');

    expect(settings.mentorModel).toBe('claude-3-7-sonnet-20250219');
    expect(settings.mentorApiKey).toBe('sk-ant-mentor');
    expect(settings.mentorBaseURL).toBe('https://api.anthropic.com/v1');
    expect(settings.mentorApiFormat).toBe('claude');
    expect(settings.mentorApiMode).toBe('custom');
    expect(settings.mentorThinkingEnabled).toBe(true);
    expect(settings.mentorThinkingBudgetTokens).toBe(8192);
  });

  it('导师槽位与主/快速同构：mentorApiMode / mentorExtraHeaders 随 profile 派生', () => {
    const deepseekMentor: ModelProfile = {
      id: 'prof-deepseek-mentor',
      name: 'DeepSeek 导师',
      apiMode: 'deepseek',
      apiFormat: 'openai',
      baseURL: '',
      apiKey: 'sk-mentor',
      model: 'deepseek-v4-pro',
      maxTokens: 32000,
    };
    const settings = normalizeSettings({
      modelProfiles: [
        deepseekMentor,
        {
          ...deepseekMentor,
          id: 'prof-primary',
          name: '主档',
          apiKey: 'sk-primary',
        },
      ],
      primaryProfileId: 'prof-primary',
      mentorProfileId: 'prof-deepseek-mentor',
    });

    expect(settings.mentorApiMode).toBe('deepseek');
    expect(settings.mentorApiFormat).toBe('openai');
    expect(settings.mentorApiKey).toBe('sk-mentor');

    const withHeaders = normalizeSettings({
      modelProfiles: [
        { ...deepseekMentor, extraHeaders: { 'X-Tenant-Id': 'acme', Host: 'evil' } },
        {
          ...deepseekMentor,
          id: 'prof-primary',
          name: '主档',
          apiKey: 'sk-primary',
        },
      ],
      primaryProfileId: 'prof-primary',
      mentorProfileId: 'prof-deepseek-mentor',
    });
    expect(withHeaders.mentorExtraHeaders).toEqual({ 'X-Tenant-Id': 'acme' });
  });

  it('legacy 平铺配置的 mentorApiMode 合成进 profile-mentor', () => {
    const settings = normalizeSettings({
      mentorModel: 'deepseek-v4-pro',
      mentorApiKey: 'sk-mentor',
      mentorApiMode: 'deepseek',
    });
    expect(settings.mentorApiMode).toBe('deepseek');
    expect(findProfileById(settings, 'profile-mentor')?.apiMode).toBe('deepseek');
  });

  it('keeps sanitized legacy headers on their own profiles after an unrelated save and reload', () => {
    const settings = normalizeSettings({
      apiMode: 'custom', apiFormat: 'openai', baseURL: 'https://primary.invalid/v1', model: 'primary',
      extraHeaders: { 'X-Primary': 'p', Host: 'ignored' },
      mentorApiMode: 'custom', mentorApiFormat: 'claude', mentorBaseURL: 'https://mentor.invalid', mentorModel: 'mentor',
      mentorExtraHeaders: { 'X-Mentor': 'm', Host: 'ignored' },
    });
    const loaded = normalizeSettings(JSON.parse(JSON.stringify({ ...settings, experimentalVoice: true })));
    expect(loaded.extraHeaders).toEqual({ 'X-Primary': 'p' });
    expect(loaded.mentorExtraHeaders).toEqual({ 'X-Mentor': 'm' });
    expect(resolvePrimaryProfile(loaded).extraHeaders).toEqual(loaded.extraHeaders);
    expect(resolveMentorProfile(loaded).extraHeaders).toEqual(loaded.mentorExtraHeaders);
    expect(resolveFastProfile(loaded).extraHeaders).toBeUndefined();
  });

  it('当指定的插槽 profileId 不存在时，自动优雅回退', () => {
    const customProfiles: ModelProfile[] = [
      {
        id: 'prof-1',
        name: 'Profile 1',
        apiMode: 'custom',
        apiFormat: 'openai',
        baseURL: '',
        apiKey: '',
        model: 'model-1',
        maxTokens: 4000,
      },
    ];

    const settings = normalizeSettings({
      modelProfiles: customProfiles,
      primaryProfileId: 'non-existent-id',
      fastProfileId: 'non-existent-fast',
      mentorProfileId: 'non-existent-mentor',
    });

    expect(settings.primaryProfileId).toBe('prof-1');
    expect(settings.fastProfileId).toBe('prof-1');
    expect(settings.mentorProfileId).toBe('prof-1');
    expect(settings.model).toBe('model-1');
  });

  it('Responses 请求使用当前模型的输出上限，旧版仅有 per-mode 配置时沿用旧值', async () => {
    const responseProfile: ModelProfile = {
      id: 'prof-ark-resp',
      name: '火山 Responses API',
      apiMode: 'custom',
      apiFormat: 'response',
      baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
      apiKey: 'sk-ark-secret',
      model: 'doubao-1.5-pro-32k',
      maxTokens: 100_000,
    };

    const legacySettings = {
      apiMode: 'custom' as const,
      apiFormat: 'response' as const,
      custom: {
        apiKey: '', baseURL: '', model: 'legacy-model', fastModel: '', maxTokens: 4000,
      },
    };
    const settings = normalizeSettings({
      ...legacySettings,
      modelProfiles: [responseProfile],
      primaryProfileId: 'prof-ark-resp',
      mentorApiFormat: 'response',
    });

    expect(settings.apiFormat).toBe('response');
    expect(settings.provider).toBe('response');
    expect(settings.model).toBe('doubao-1.5-pro-32k');
    expect(settings.baseURL).toBe('https://ark.cn-beijing.volces.com/api/v3');
    expect(settings.mentorApiFormat).toBe('response');
    expect(normalizeSettings(legacySettings).maxTokens).toBe(4000);

    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => new Response(
      'data: {"type":"response.completed","response":{"status":"completed"}}\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } },
    ));
    await new ResponseProvider({ apiKey: 'test-key', baseURL: settings.baseURL, fetchFn })
      .streamChat({ ...buildPrimaryModelRoute(settings), messages: [] }, () => {});
    expect(JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body))).toMatchObject({
      model: responseProfile.model,
      max_output_tokens: 100_000,
    });
  });

  it('maxContextTokens 默认值为 200,000', () => {
    const settings = normalizeSettings({});
    expect(settings.maxContextTokens).toBe(200_000);
    const primary = resolvePrimaryProfile(settings);
    expect(primary?.maxContextTokens).toBe(200_000);
  });

  it('更新 maxContextTokens 同步更新 activePrimaryProfile.maxContextTokens', () => {
    const base = normalizeSettings({});
    const updated = normalizeSettings({
      ...base,
      maxContextTokens: 180_000,
    });
    expect(updated.maxContextTokens).toBe(180_000);
    const primary = resolvePrimaryProfile(updated);
    expect(primary?.maxContextTokens).toBe(180_000);
  });

  it.each([500_000, 220_000])('保留明确设置的上下文上限 %i', (maxContextTokens) => {
    const legacy = normalizeSettings({ maxContextTokens });
    expect(legacy.maxContextTokens).toBe(maxContextTokens);
    expect(resolvePrimaryProfile(legacy)?.maxContextTokens).toBe(maxContextTokens);

    const profile: ModelProfile = {
      ...createDefaultProfile('Responses API'),
      apiFormat: 'response',
      maxContextTokens,
    };
    const settings = normalizeSettings({ modelProfiles: [profile] });
    expect(settings.maxContextTokens).toBe(maxContextTokens);
    expect(resolvePrimaryProfile(settings)?.maxContextTokens).toBe(maxContextTokens);
    expect(resolvePrimaryProfile(normalizeSettings(settings))?.maxContextTokens).toBe(maxContextTokens);
  });

  it('编辑非槽位 profile（local）往返 normalize 不被遗留 per-mode 配置覆盖', () => {
    const base = normalizeSettings({});
    const edited = base.modelProfiles.map((p) =>
      p.id === 'profile-local'
        ? { ...p, model: 'qwen3-coder', baseURL: 'http://127.0.0.1:9999/v1', apiKey: 'sk-local' }
        : p
    );
    const roundTripped = normalizeSettings({ ...base, modelProfiles: edited });

    const local = roundTripped.modelProfiles.find((p) => p.id === 'profile-local');
    expect(local?.model).toBe('qwen3-coder');
    expect(local?.baseURL).toBe('http://127.0.0.1:9999/v1');
    expect(local?.apiKey).toBe('sk-local');
    // 遗留 local 配置是派生视图，随 profile 同步（单一真相）
    expect(roundTripped.local.model).toBe('qwen3-coder');
    expect(roundTripped.local.baseURL).toBe('http://127.0.0.1:9999/v1');
    expect(roundTripped.local.apiKey).toBe('sk-local');
  });

  it('编辑兼任 mentor 的 custom profile：字段保留且 mentor 派生同步', () => {
    const base = normalizeSettings({});
    expect(base.mentorProfileId).toBe('profile-custom');
    const edited = base.modelProfiles.map((p) =>
      p.id === 'profile-custom'
        ? { ...p, model: 'gpt-4.1-mini', baseURL: 'https://api.openai.com/v1', apiKey: 'sk-custom' }
        : p
    );
    const roundTripped = normalizeSettings({ ...base, modelProfiles: edited });

    const custom = roundTripped.modelProfiles.find((p) => p.id === 'profile-custom');
    expect(custom?.apiKey).toBe('sk-custom');
    expect(roundTripped.mentorApiKey).toBe('sk-custom');
    expect(roundTripped.mentorModel).toBe('gpt-4.1-mini');
    // 遗留 custom 配置同样从 profile 派生
    expect(roundTripped.custom.apiKey).toBe('sk-custom');
    expect(roundTripped.custom.model).toBe('gpt-4.1-mini');
  });

  it('fast 凭据派生自 active fast profile（换槽后同步切换）', () => {
    const base = normalizeSettings({});
    expect(base.fastApiMode).toBe('deepseek');
    expect(base.fastApiKey).toBe('');
    expect(base.fastBaseURL).toBe('');

    const customProfile = base.modelProfiles.find((p) => p.id === 'profile-custom')!;
    const withCustomFast = normalizeSettings({ ...base, fastProfileId: customProfile.id });
    expect(withCustomFast.fastModel).toBe(customProfile.model);
    expect(withCustomFast.fastApiMode).toBe('custom');
    expect(withCustomFast.fastApiFormat).toBe('openai');
    expect(withCustomFast.fastApiKey).toBe(customProfile.apiKey);
    expect(withCustomFast.fastBaseURL).toBe(customProfile.baseURL);
  });
});

describe('normalizeSettings extraHeaders（自定义请求头）', () => {
  const profileWith = (extra: Partial<ModelProfile>): ModelProfile => ({
    ...createDefaultProfile('p1', 'custom'),
    ...extra,
  });

  it('主配置档的合法头透传到扁平 extraHeaders', () => {
    const settings = normalizeSettings({
      modelProfiles: [profileWith({ extraHeaders: { 'X-Tenant-Id': 'acme', '  ': 'skip' } })],
    });
    expect(settings.extraHeaders).toEqual({ 'X-Tenant-Id': 'acme' });
  });

  it('剥离保留头与空值；全被剥离时回退 undefined', () => {
    const settings = normalizeSettings({
      modelProfiles: [
        profileWith({
          extraHeaders: {
            Authorization: 'Bearer evil',
            'content-type': 'text/plain',
            'X-Empty': '  ',
          },
        }),
      ],
    });
    expect(settings.extraHeaders).toBeUndefined();
    const primary = resolvePrimaryProfile(settings);
    expect(primary.extraHeaders).toBeUndefined();
  });

  it('非主配置档的头不进入扁平 extraHeaders', () => {
    const primary = profileWith({ id: 'p-primary', extraHeaders: { 'X-A': '1' } });
    const fast = profileWith({ id: 'p-fast', extraHeaders: { 'X-B': '2' } });
    const settings = normalizeSettings({
      modelProfiles: [primary, fast],
      primaryProfileId: 'p-primary',
      fastProfileId: 'p-fast',
    });
    expect(settings.extraHeaders).toEqual({ 'X-A': '1' });
  });

  it('无配置档时清洗扁平输入 extraHeaders', () => {
    const settings = normalizeSettings({
      extraHeaders: { 'x-ok': 'v', Host: 'evil' },
    });
    expect(settings.extraHeaders).toEqual({ 'x-ok': 'v' });
  });
});
