import { describe, expect, it } from 'vitest';
import {
  buildModeSystemPrompt,
  buildMinimalToolSurfaceSection,
  BUILTIN_AGENTS,
  resolveAgentPrompt,
  buildSkillsSection,
  buildSessionBootstrapPrompt,
  buildRuntimeSystemPrompt,
  buildRuntimeUserPrompt,
  buildStructuredUserPrompt,
  collectPromptToolRefs,
  createDefaultUserPromptSections,
  ImmutablePrefix,
  parseStructuredUserPrompt,
  validateUserPrompt,
  DEFAULT_PROMPT_TOOL_NAMES,
  isMinimalAgentToolName,
  isPromptToolVisible,
  type SkillDefinition,
} from '../src';

describe('promptSystem', () => {
  const skills: SkillDefinition[] = [
    {
      name: 'search',
      description: '搜索资料',
      prompt: '优先查官方文档。',
    },
    {
      name: 'release',
      description: '发布检查',
      prompt: '先检查构建产物。',
    },
  ];

  it('builds a stable runtime system prompt without per-turn diagnostics or skills', () => {
    const prompt = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      rulesSection: '## 项目规则\n- 先跑测试',
      toolNames: ['edit', 'graph', 'exec'],
    });

    expect(prompt).toContain('资深软件工程师');
    expect(prompt).toContain('## 项目规则');
    expect(prompt).toContain('你处于 Agent 模式');
    expect(prompt).not.toContain('项目 Skills');
    expect(prompt).not.toContain('项目诊断');
  });

  it('injects project rules into the subagent system prompt', () => {
    const prompt = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      subagent: true,
      extraSections: ['你是 explore 子代理。'],
      rulesSection: '## 项目规则\n- 先跑测试',
      toolNames: ['read'],
    });
    expect(prompt).toContain('你是 explore 子代理。');
    expect(prompt).toContain('## 项目规则');
    expect(prompt).toContain('先跑测试');
  });

  it('includes graph tool constraint when graph is in toolNames', () => {
    const prompt = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      toolNames: ['graph'],
    });
    expect(prompt).toContain('graph');
    expect(prompt).toContain('查源码核实');
  });

  it('includes bash constraint when present', () => {
    const prompt = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      toolNames: ['bash'],
    });
    expect(prompt).toContain('bash');
    expect(prompt).toContain('background');
    expect(prompt).toContain('workdir');
  });

  it('lsp constraint does not mention diagnostics as lsp action', () => {
    const prompt = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      toolNames: ['lsp'],
    });
    expect(prompt).toContain('lsp');
    expect(prompt).not.toContain('`diagnostics`');
  });

  it('includes diagnostics standalone constraint', () => {
    const prompt = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      toolNames: ['diagnostics'],
    });
    expect(prompt).toContain('diagnostics');
    expect(prompt).toContain('诊断不能替代测试和编译');
  });

  it('includes write/edit/patch parameter guidance', () => {
    const prompt = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      toolNames: ['write', 'edit', 'patch'],
    });
    expect(prompt).toContain('relativePath');
    expect(prompt).toContain('SEARCH/REPLACE');
    expect(prompt).toContain('项目记忆');
  });

  it('includes web_search constraint in ask mode', () => {
    const prompt = buildRuntimeSystemPrompt({
      mode: 'ask',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      toolNames: ['websearch', 'webfetch'],
    });
    expect(prompt).toContain('websearch');
    expect(prompt).toContain('webfetch');
  });

  it('v5：记忆指导走 Bootstrap（MEMORY.md 由记忆管家维护），系统提示不再教 memory_write', () => {
    const prompt = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      toolNames: ['write'],
    });
    expect(prompt).not.toContain('memory_write');
    expect(prompt).not.toContain('记忆账本');

    const bootstrap = buildSessionBootstrapPrompt({
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      memorySection: '- 用户偏好中文回复',
    });
    expect(bootstrap).toContain('## 项目记忆');
    expect(bootstrap).toContain('- 用户偏好中文回复');
  });

  it('does NOT include project memory in ask mode even with write tool', () => {
    const prompt = buildRuntimeSystemPrompt({
      mode: 'ask',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      toolNames: ['write'],
    });
    expect(prompt).not.toContain('项目记忆');
  });

  it('includes question constraint only in plan mode', () => {
    const planPrompt = buildRuntimeSystemPrompt({
      mode: 'plan',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      toolNames: ['question'],
    });
    expect(planPrompt).toContain('question');

    const agentPrompt = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      toolNames: ['question'],
    });
    expect(agentPrompt).not.toContain('需求模糊时调用');
  });

  it('keeps the immutable prefix stable when only the custom guidance changes', () => {
    const systemPrompt = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      rulesSection: '## 项目规则\n- 先跑测试',
      toolNames: ['edit'],
    });
    const prefixA = new ImmutablePrefix({
      systemPrompt,
      tools: [],
      model: 'deepseek-v4-pro',
      parameters: { temperature: 0.7, topP: 0.9, maxTokens: 393_216, thinkingEnabled: true },
    });
    const prefixB = new ImmutablePrefix({
      systemPrompt,
      tools: [],
      model: 'deepseek-v4-pro',
      parameters: { temperature: 0.7, topP: 0.9, maxTokens: 393_216, thinkingEnabled: true },
    });

    const bootstrapA = buildSessionBootstrapPrompt({
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      skillsSection: buildSkillsSection(skills, 'zh-CN'),
      customPromptSection: '## 执行方式\n优先直接执行。',
    });
    const bootstrapB = buildSessionBootstrapPrompt({
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      skillsSection: buildSkillsSection(skills, 'zh-CN'),
      customPromptSection: '## 执行方式\n优先最小改动。',
    });
    const turnPrompt = buildRuntimeUserPrompt({
      mode: 'agent',
      input: '修复当前报错',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
    });

    expect(prefixA.computeHash()).toBe(prefixB.computeHash());
    expect(bootstrapA).not.toBe(bootstrapB);
    expect(bootstrapA).toContain('## 项目 Skills');
    expect(bootstrapA).toContain('`search`: 搜索资料');
    expect(bootstrapA).toContain('## 长期附加指导');
    expect(turnPrompt).not.toContain('## 项目文件夹');
  });

  it('renders the absolute workspace path in Session Bootstrap, not in the immutable prefix', () => {
    const systemPrompt = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath: '/Users/dev/secret-project',
      lang: 'zh-CN',
      toolNames: ['edit'],
    });
    expect(systemPrompt).not.toContain('/Users/dev/secret-project');
    expect(systemPrompt).not.toContain('## 项目文件夹');

    const bootstrap = buildSessionBootstrapPrompt({
      workspacePath: '/Users/dev/secret-project',
      lang: 'zh-CN',
    });
    expect(bootstrap).toContain('## 项目文件夹');
    expect(bootstrap).toContain('/Users/dev/secret-project');

    const subagentPrompt = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath: '/Users/dev/secret-project',
      lang: 'en',
      toolNames: ['read'],
      subagent: true,
    });
    expect(subagentPrompt).not.toContain('/Users/dev/secret-project');
  });

  it('keeps the no-workspace reminder in the mode prompt without leaking a path', () => {
    const noWorkspace = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath: '',
      lang: 'zh-CN',
      toolNames: ['edit'],
    });
    expect(noWorkspace).toContain('未选择项目文件夹');

    const bootstrap = buildSessionBootstrapPrompt({ workspacePath: '  ', lang: 'zh-CN' });
    expect(bootstrap).not.toContain('## 项目文件夹');
  });

  it('keeps full skill content out of per-turn runtime prompts', () => {
    const prompt = buildRuntimeUserPrompt({
      mode: 'agent',
      input: '请搜索最新官方 docs',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
    });

    expect(prompt).not.toContain('项目 Skills');
    expect(prompt).not.toContain('优先查官方文档。');
  });

  it('keeps project overview and diagnostics out of per-turn prompts (agent fetches via tools)', () => {
    // Per-turn user messages sit at the request tail and never hit the prefix
    // cache; large project overviews/diagnostics there burn fresh tokens every
    // round. The agent uses graph / diagnostics tools on demand instead.
    for (const lang of ['zh-CN', 'zh-TW', 'en'] as const) {
      const prompt = buildRuntimeUserPrompt({
        mode: 'agent',
        input: '修复构建错误',
        workspacePath: '/tmp/project',
        lang,
      });
      expect(prompt).not.toContain('项目结构概览');
      expect(prompt).not.toContain('項目結構概覽');
      expect(prompt).not.toContain('Project Structure Overview');
      expect(prompt).not.toContain('项目诊断');
      expect(prompt).not.toContain('項目診斷');
      expect(prompt).not.toContain('Project Diagnostics');
    }
  });

  it('labels app-mode user turns as an app task, not a generate-app command', () => {
    const zh = buildRuntimeUserPrompt({
      mode: 'app',
      input: 'p0、p1 按钮挤到一起了',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
    });
    expect(zh).toContain('## 应用任务');
    expect(zh).toContain('p0、p1 按钮挤到一起了');
    expect(zh).not.toContain('## 生成应用');

    const zhTW = buildRuntimeUserPrompt({
      mode: 'app',
      input: '修按鈕',
      workspacePath: '/tmp/project',
      lang: 'zh-TW',
    });
    expect(zhTW).toContain('## 應用任務');
    expect(zhTW).not.toContain('## 生成應用');

    const en = buildRuntimeUserPrompt({
      mode: 'app',
      input: 'fix the squeezed filters',
      workspacePath: '/tmp/project',
      lang: 'en',
    });
    expect(en).toContain('## App Task');
    expect(en).not.toContain('## Generate App');
  });

  it('marks the injected todo digest as background-only state', () => {
    const digest = '[TodoList] 目标: 旧任务\n  ○ t1: 旧步骤 ← current';
    const zhPrompt = buildRuntimeUserPrompt({
      mode: 'agent',
      input: '讲个笑话',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      todoDigest: digest,
    });
    expect(zhPrompt).toContain('## 当前任务清单（背景进度，仅供了解；当前回合的行动以用户最新消息为准）');
    expect(zhPrompt).toContain(digest);

    const enPrompt = buildRuntimeUserPrompt({
      mode: 'agent',
      input: 'tell me a joke',
      workspacePath: '/tmp/project',
      lang: 'en',
      todoDigest: digest,
    });
    expect(enPrompt).toContain('## Current Task List (background progress, for awareness only');

    const noDigest = buildRuntimeUserPrompt({
      mode: 'agent',
      input: '讲个笑话',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
    });
    expect(noDigest).not.toContain('当前任务清单');
  });

  it('flags obviously dynamic user prompt content', () => {
    const result = validateUserPrompt('请在回答中加入 [TIMESTAMP] 和 ${env}');
    expect(result.valid).toBe(false);
    expect(result.issues).toHaveLength(2);
  });

  it('builds and parses structured user prompt sections', () => {
    const sections = createDefaultUserPromptSections('zh-CN');
    sections.appendix = '回答中优先给出验证命令。';

    const prompt = buildStructuredUserPrompt(sections, 'zh-CN');
    const parsed = parseStructuredUserPrompt(prompt);

    expect(prompt).toContain('## 执行方式');
    expect(prompt).toContain('## 补充约束');
    expect(parsed).toEqual(sections);
  });

  it('includes architect references when mentorEnabled is true', () => {
    const prompt = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      toolNames: ['graph', 'lsp', 'task'],
      mentorEnabled: true,
    });
    expect(prompt).toContain('架构师');
    expect(prompt).not.toContain('必须先向架构师汇报');
    expect(prompt).toContain('主代理负责复核和交付');
  });

  it('excludes architect references when mentorEnabled is false', () => {
    const prompt = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      toolNames: ['graph', 'lsp', 'task'],
      mentorEnabled: false,
    });
    expect(prompt).not.toContain('架构师');
    expect(prompt).not.toContain('必须先向架构师汇报');
    expect(prompt).not.toContain('如果架构师调用失败');
  });

  it('excludes architect references by default when mentorEnabled is not specified', () => {
    const prompt = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      toolNames: ['graph', 'lsp', 'task'],
    });
    expect(prompt).not.toContain('架构师');
  });

  it('lists custom delegable agents in the task strategy catalog', () => {
    const prompt = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      toolNames: ['task'],
      delegableAgents: [
        { name: 'explore', description: '代码分析' },
        { name: 'reviewer', description: '代码审查' },
      ],
    });
    expect(prompt).toContain('reviewer — 代码审查');
    expect(prompt).not.toContain('mentor —');
    expect(prompt).not.toContain('只有文件写入');
    expect(prompt).toContain('并行');
  });

  it('includes read_image hint only when read_image is in toolNames', () => {
    const withTool = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      toolNames: ['read', 'read_image'],
    });
    expect(withTool).toContain('[read_image]');

    const withoutTool = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      toolNames: ['read'],
    });
    expect(withoutTool).not.toContain('read_image');
  });

  it('omits app_render section outside app mode even when app_render is in toolNames', () => {
    const prompt = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      toolNames: ['read', 'app_render'],
    });
    expect(prompt).not.toContain('app_render');
    expect(prompt).not.toContain('应用渲染');
  });

  it('includes app_render section in app mode', () => {
    const prompt = buildRuntimeSystemPrompt({
      mode: 'app',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      toolNames: ['app_render'],
    });
    expect(prompt).toContain('app_render');
    expect(prompt).toContain('应用渲染');
    expect(prompt).not.toContain('app_start');
  });

  it('keeps plugin constraints without loading unrelated manifest examples', () => {
    for (const lang of ['zh-CN', 'zh-TW', 'en'] as const) {
      const prompt = buildRuntimeSystemPrompt({ mode: 'app', workspacePath: '/tmp/project', lang });
      for (const token of ['kind:"plugin"', 'overlay', 'panel', 'inbox', 'papr.events.on', 'papr.window.setSize', 'guide="sdk"']) {
        expect(prompt).toContain(token);
      }
      expect(prompt).not.toMatch(/stock-ticker|arch-canvas|AI Todo App|readme-dashboard/);
    }
  });

  it('app_publish points at session catalog, with app_list as discovery fallback', () => {
    for (const lang of ['zh-CN', 'zh-TW', 'en'] as const) {
      const prompt = buildRuntimeSystemPrompt({
        mode: 'agent',
        workspacePath: '/tmp/project',
        lang,
        toolNames: ['app_publish', 'app_list'],
      });
      expect(prompt).toContain('app_publish');
      // 目录为空时不再硬死锁：app_publish 文案引导用 app_list 兜底发现（T1/T6）。
      expect(prompt).toContain('app_list');
    }
    const zhCN = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      toolNames: ['app_publish'],
    });
    expect(zhCN).toContain('已启用插件');
    expect(zhCN).toContain('停用');
    expect(zhCN).not.toContain('app_list');
    const en = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath: '/tmp/project',
      lang: 'en',
      toolNames: ['app_publish'],
    });
    expect(en).toContain('Enabled plugins');
  });

  it('injects pluginsSection into session bootstrap and omits it when empty', () => {
    const withPlugins = buildSessionBootstrapPrompt({
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      pluginsSection: '## 已启用插件\n- `arch-canvas`',
    });
    expect(withPlugins).toContain('## 已启用插件');
    expect(withPlugins).toContain('arch-canvas');
    const empty = buildSessionBootstrapPrompt({
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
    });
    expect(empty).not.toContain('已启用插件');
  });

  it('app mode workflow references real tool names, not hidden workspace_* internals', () => {
    for (const lang of ['zh-CN', 'zh-TW', 'en'] as const) {
      const prompt = buildRuntimeSystemPrompt({
        mode: 'app',
        workspacePath: '/tmp/project',
        lang,
        toolNames: ['read', 'list', 'grep', 'glob', 'app_render', 'app_list', 'app_start', 'app_stop', 'app_delete'],
      });
      expect(prompt).not.toContain('workspace_read_file');
      expect(prompt).not.toContain('workspace_write_file');
      expect(prompt).not.toContain('workspace_list_files');
      expect(prompt).not.toContain('workspace_search_text');
    }
  });

  it('preserves App SDK, sandbox, layout, permissions and lifecycle contracts in every locale', () => {
    for (const lang of ['zh-CN', 'zh-TW', 'en'] as const) {
      const prompt = buildRuntimeSystemPrompt({ mode: 'app', workspacePath: '/tmp/project', lang });
      for (const token of [
        '.CodePapr/apps/<appId>/', 'kebab-case', 'manifest.json', 'papr/0.1', 'css/theme.css',
        'script type="module" src="js/main.js"', 'window.papr', 'papr.agent.run', 'manifest.agents',
        'papr.http.request', 'papr.fs', 'base64', 'papr.db', 'network:false', 'CSP', 'local:"write"',
        'server/index.js', 'process.env.PORT', 'process.env.HOST', '127.0.0.1', 'window.__PAPR_BACKEND_URL',
        'html[data-mode="light"]', 'html[data-mode="dark"]', '--bg', '#0a0c12', '#f7f4ef', '#d9673e', '#6366f1',
        'app_render', 'app_list', 'app_start', 'app_stop', 'app_delete',
      ]) expect(prompt).toContain(token);
      expect(prompt).not.toMatch(/prefers-color-scheme|skill_load/);
      expect(prompt.length).toBeLessThan(lang === 'en' ? 9000 : 5000);
    }
    const zh = buildRuntimeSystemPrompt({ mode: 'app', workspacePath: '.' });
    expect(zh).toContain('保留现有功能和数据');
    expect(zh).toContain('持久化默认用 papr.db');
    expect(zh).toContain('自动创建子目录');
    expect(zh).toContain('Agent 读不到 papr.db');
    expect(zh).toContain('创建后不要自动启动');
    expect(zh).toContain('挂载成功不代表交互通过');
  });

  it('keeps intent, approval and verification separate from tool hints', () => {
    const opts = { workspacePath: '.', toolNames: [] };
    const agent = buildRuntimeSystemPrompt({ ...opts, mode: 'agent' });
    expect(agent).toContain('先思考');
    expect(agent).toContain('保持只读');
    expect(agent).toContain('重大改动运行相关测试和编译');
    expect(agent).toContain('记忆候选：');
    expect(agent).not.toMatch(/每改完一个文件|必须先向架构师|\[task\]/);
    const plan = buildRuntimeSystemPrompt({ ...opts, mode: 'plan' });
    expect(plan).toContain('获明确实施授权前保持只读');
    expect(plan).toContain('无需再次确认');
    expect(plan).not.toContain('question');
    for (const mode of ['ask', 'plan', 'agent', 'app'] as const) {
      const prompt = buildRuntimeSystemPrompt({ ...opts, mode, mentorEnabled: true });
      expect([...collectPromptToolRefs(prompt)]).toEqual([]);
    }
  });

  it('does not add delivery instructions to internal output protocols', () => {
    const prompt = buildRuntimeSystemPrompt({
      subagent: true, mode: 'agent', workspacePath: '.', toolNames: [], extraSections: ['JSON_ONLY'],
    });
    expect(prompt).toContain('JSON_ONLY');
    expect(prompt).not.toMatch(/记忆候选|codepapr-file|Agent 模式|\[task\]|diagnostics/);
    for (const name of ['explore', 'scout', 'mentor']) {
      const agent = BUILTIN_AGENTS.find(a => a.name === name)!;
      const prompts = ['zh-CN', 'zh-TW', 'en'].map(lang => resolveAgentPrompt(agent, lang));
      expect(new Set(prompts).size).toBe(3);
      for (const text of prompts) {
        expect(text.toLowerCase()).toContain(name);
        expect([...collectPromptToolRefs(text)]).toEqual([]);
      }
    }
  });

  it('restricts the minimal bootstrap to the active mode', () => {
    for (const lang of ['zh-CN', 'zh-TW', 'en'] as const) {
      const ask = buildMinimalToolSurfaceSection(lang, 'ask');
      expect(ask).toContain('read / grep / websearch / webfetch');
      expect(ask).not.toMatch(/edit|write|bash/);
      expect(buildMinimalToolSurfaceSection(lang, 'agent')).toContain('bash');
    }
  });

  it('all mode prompts pass the ImmutablePrefix static-content guard', () => {
    // 回归：app 模式后端示例曾含 `${API}` 模板字面量，命中缓存层的动态内容拦截，
    // 导致 app 模式直接报 "System prompt contains dynamic content" 无法使用。
    for (const mode of ['ask', 'plan', 'agent', 'app'] as const) {
      for (const lang of ['zh-CN', 'zh-TW', 'en'] as const) {
        const prompt = buildRuntimeSystemPrompt({ mode, workspacePath: '/tmp/project', lang });
        expect(
          () =>
            new ImmutablePrefix({
              systemPrompt: prompt,
              tools: [],
              model: 'test-model',
              parameters: { temperature: 0.7, topP: 0.9, maxTokens: 2000 },
            }),
          `mode=${mode} lang=${lang} 的系统提示词含动态内容`,
        ).not.toThrow();
      }
    }
  });

  it('suppresses mutating tool hints in ask mode but keeps read-only git hint', () => {
    const prompt = buildRuntimeSystemPrompt({
      mode: 'ask',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      toolNames: ['read', 'write', 'edit', 'patch', 'git', 'lsp_edit'],
    });
    expect(prompt).not.toContain('SEARCH/REPLACE');
    expect(prompt).not.toContain('lsp_edit');
    // T4：ask 保留 git，但只暴露只读 action，不提 stage/commit。
    expect(prompt).toContain('git(action: status/diff/log)');
    expect(prompt).toContain('只读解答');
    expect(prompt).not.toContain('action: commit');
  });
});

describe('极简工具面 prompt 卫生（不引用不存在工具）', () => {
  function minimalNamesFor(mode: 'ask' | 'plan' | 'agent' | 'app'): string[] {
    return DEFAULT_PROMPT_TOOL_NAMES
      .filter((n) => isPromptToolVisible(n, mode, { multimodalEnabled: false, mcpSearchEnabled: false }))
      .filter((n) => isMinimalAgentToolName(n));
  }

  it('collectPromptToolRefs：识别工具用法形态，不误伤 action 枚举与普通词', () => {
    expect([...collectPromptToolRefs('立即调用 `todo` 管理')]).toEqual(['todo']);
    expect([...collectPromptToolRefs('必须先 `diagnostics(relativePath)` 检查')]).toEqual(['diagnostics']);
    expect([...collectPromptToolRefs('必须先用 read/graph/lsp 核实')].sort()).toEqual(['graph', 'lsp', 'read']);
    // bash 的 action 枚举 list/stop 不是工具引用（stop 不是工具 id，整条链不成立）。
    expect([...collectPromptToolRefs('用 `bash(action: list/stop)` 管理')]).toEqual(['bash']);
    // 裸词 prose 不算。
    expect([...collectPromptToolRefs('browser navigation already handles waiting')]).toEqual([]);
    // [todo] / [git] 标记形态。
    expect([...collectPromptToolRefs('- [git] inspect repo')]).toEqual(['git']);
  });

  for (const mode of ['ask', 'plan', 'agent', 'app'] as const) {
    for (const lang of ['zh-CN', 'zh-TW', 'en'] as const) {
      it(`不变式：mode=${mode} lang=${lang} 极简 prompt 每一行引用的工具都在 allowlist∩mode 内`, () => {
        const allowed = new Set(minimalNamesFor(mode));
        const prompt = buildModeSystemPrompt({
          mode,
          workspacePath: '/tmp/project',
          lang,
          toolNames: [...allowed],
          mentorEnabled: false,
          toolProfile: 'minimal',
        });
        const stale = new Set<string>();
        for (const line of prompt.split('\n')) {
          for (const ref of collectPromptToolRefs(line)) {
            if (!allowed.has(ref)) stale.add(`${ref}  <= ${line.slice(0, 60)}`);
          }
        }
        expect([...stale]).toEqual([]);
      });
    }
  }

  it('minimal+agent：剔除 todo/diagnostics/task 委派行，保留核心指令与 [bash]/[web]', () => {
    const prompt = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      toolNames: minimalNamesFor('agent'),
      toolProfile: 'minimal',
    });
    expect(prompt).not.toContain('`todo`');
    expect(prompt).not.toContain('`diagnostics(');
    expect(prompt).not.toContain('委派 **Explore**');
    expect(prompt).not.toContain('[todo]');
    expect(prompt).not.toContain('[git]');
    expect(prompt).not.toContain('[lsp]');
    // allowlist 内工具的指引保留。
    expect(prompt).toContain('[bash]');
    expect(prompt).toContain('[web]');
    expect(prompt).toContain('你处于 Agent 模式');
  });

  it('minimal+plan：question 提示被剔除（question 不在极简档）', () => {
    const prompt = buildRuntimeSystemPrompt({
      mode: 'plan',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      toolNames: minimalNamesFor('plan'),
      toolProfile: 'minimal',
    });
    expect(prompt).not.toContain('`question`');
    expect(prompt).toContain('你处于 Plan 模式');
  });

  it('minimal+ask：read/graph/lsp 核实行被剔除（graph/lsp 不在极简档）', () => {
    const prompt = buildRuntimeSystemPrompt({
      mode: 'ask',
      workspacePath: '/tmp/project',
      lang: 'zh-CN',
      toolNames: minimalNamesFor('ask'),
      toolProfile: 'minimal',
    });
    expect(prompt).not.toContain('read/graph/lsp');
    expect(prompt).toContain('你处于 Ask 模式');
  });

  it('default 档逐字节不变：toolProfile 省略与传 default 输出一致', () => {
    for (const mode of ['ask', 'plan', 'agent', 'app'] as const) {
      for (const lang of ['zh-CN', 'zh-TW', 'en'] as const) {
        const base = buildModeSystemPrompt({ mode, workspacePath: '/tmp/project', lang });
        const explicitDefault = buildModeSystemPrompt({
          mode,
          workspacePath: '/tmp/project',
          lang,
          toolProfile: 'default',
        });
        expect(explicitDefault).toBe(base);
      }
    }
  });
});
