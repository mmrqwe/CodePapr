/**
 * Parity guard：headless harness 的工具目录必须与桌面注册表（
 * registerWorkspaceTools + todo，经 agentFactory 相同的
 * FilteringToolRegistry 包装）逐 mode 一致，仅差评测边界内明确豁免的
 * UI-bound 工具集和 diagnostics 的项目级分支。桌面新增/调整可见工具而未同步 catalog 时，本测试
 * 必须失败。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  FilteringToolRegistry,
  ToolRegistry,
  allowToolForReadOnlyMode,
  readOnlyModeBlockMessage,
  isReadOnlyMode,
  applyMinimalToolProfile,
  MINIMAL_AGENT_TOOLS,
  WORKSPACE_INTELLIGENCE_TOOL_DEFINITIONS,
} from '@codepapr/core';

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(async (_command: string, _args?: Record<string, unknown>) => ({})),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));

import { registerWorkspaceTools } from '../tools/workspaceTools';
import { registerTodoListTools } from '../tools/todoListTool';
import {
  HEADLESS_UI_BOUND_EXCLUDED,
  buildHeadlessToolDefinitions,
} from './headlessToolCatalog';

/**
 * P0 评测边界（唯一允许 catalog 少于桌面注册表的名字集）。
 * 桌面若新增 UI-bound 可见工具，omitted 会包含未登记名字 → 本测试失败，
 * 强制显式修订边界；桌面新增非 UI-bound 工具被 catalog 漏掉同理失败。
 */
const HEADLESS_UI_BOUND_OMISSION_UNIVERSE: ReadonlySet<string> = new Set<string>([
  ...HEADLESS_UI_BOUND_EXCLUDED,
]);

interface Case {
  mode: 'ask' | 'plan' | 'agent';
  multimodalEnabled: boolean;
}

const CASES: Case[] = [
  { mode: 'ask', multimodalEnabled: false },
  { mode: 'ask', multimodalEnabled: true },
  { mode: 'plan', multimodalEnabled: false },
  { mode: 'plan', multimodalEnabled: true },
  { mode: 'agent', multimodalEnabled: false },
  { mode: 'agent', multimodalEnabled: true },
];

function desktopVisibleNames(testCase: Case): string[] {
  return desktopVisibleTools(testCase)
    .map((tool) => tool.name)
    .sort();
}

function catalogNames(testCase: Case): string[] {
  return buildHeadlessToolDefinitions(testCase)
    .map((tool) => tool.name)
    .sort();
}

/** 桌面极简路径的镜像：registerWorkspaceTools（含 mode 过滤）→ 跳过
 *  todo（与 WorkerBackedAgent/agentFactory 一致）→ applyMinimalToolProfile。 */
function desktopMinimalNames(testCase: Case): string[] {
  const inner: ToolRegistry = isReadOnlyMode(testCase.mode)
    ? new FilteringToolRegistry(allowToolForReadOnlyMode, readOnlyModeBlockMessage)
    : new ToolRegistry();
  registerWorkspaceTools(inner, '/tmp/ws', undefined, undefined, {
    mode: testCase.mode,
    multimodalEnabled: testCase.multimodalEnabled,
    sessionId: 's1',
  });
  applyMinimalToolProfile(inner, 'minimal');
  return inner
    .getLlmTools()
    .map((tool) => tool.name)
    .sort();
}

describe('headlessToolCatalog ↔ desktop registry parity', () => {
  for (const testCase of CASES) {
    it(`mode=${testCase.mode} mm=${testCase.multimodalEnabled}`, () => {
      const desktop = desktopVisibleNames(testCase);
      const catalog = catalogNames(testCase);
      const omitted = desktop.filter((name) => !catalog.includes(name)).sort();
      const added = catalog.filter((name) => !desktop.includes(name)).sort();
      // catalog 绝不允许发明桌面不暴露的工具。
      expect(added).toEqual([]);
      // 差异只能是「已登记的 UI-bound 排除项 ∩ 桌面本模式可见集」。
      expect(omitted).toEqual(
        desktop.filter((name) => HEADLESS_UI_BOUND_OMISSION_UNIVERSE.has(name)).sort()
      );
      // 唯一按参数缩减的工具是 diagnostics，Rust 只接管 LSP 分支。
      const desktopTools = desktopVisibleTools(testCase);
      const catalogTools = buildHeadlessToolDefinitions(testCase);
      for (const tool of catalogTools) {
        if (tool.name === 'diagnostics') {
          const desktopDef = desktopTools.find((item) => item.name === 'diagnostics')!;
          expect(Object.keys(desktopDef.parameters.properties).sort()).toEqual(['project', 'relativePath']);
          const lsp = WORKSPACE_INTELLIGENCE_TOOL_DEFINITIONS.find((item) => item.name === 'workspace_lsp_diagnostics');
          expect(tool).toEqual({ ...lsp, name: 'diagnostics' });
          expect(tool.parameters.properties).not.toHaveProperty('project');
          expect(tool.description).not.toMatch(/project:true|lint\/typecheck/);
          continue;
        }
        expect(desktopTools.find((item) => item.name === tool.name)).toEqual(tool);
      }
    });
  }

  it('Ask schemas only advertise read operations and leave writable sessions intact', () => {
    const fields = (mode: Case['mode'], name: string) =>
      desktopVisibleTools({ mode, multimodalEnabled: false }).find(t => t.name === name)!.parameters.properties;
    expect(fields('ask', 'webfetch')).not.toHaveProperty('save');
    expect(fields('ask', 'git').action).toMatchObject({ enum: ['status', 'diff', 'log'] });
    expect(fields('ask', 'browser').action).toMatchObject({ enum: ['get', 'read'] });
    expect(fields('agent', 'webfetch')).toHaveProperty('save');
    expect(fields('agent', 'git').action).toMatchObject({ enum: expect.arrayContaining(['commit']) });
    expect(fields('agent', 'browser').action).toMatchObject({ enum: expect.arrayContaining(['screenshot']) });
  });

  it('a count alone cannot register task without agent definitions or handlers', () => {
    const legacy = { mode: 'agent' as const, multimodalEnabled: true, agentDefinitionsCount: 1 };
    const tools = buildHeadlessToolDefinitions(legacy);
    expect(tools.map((tool) => tool.name)).not.toContain('task');
    expect(tools).toEqual(buildHeadlessToolDefinitions({ mode: 'agent', multimodalEnabled: true }));
  });

  it('harness 永不暴露 app-only 工具（评测边界）', () => {
    for (const mode of ['ask', 'plan', 'agent'] as const) {
      const names = catalogNames({ mode, multimodalEnabled: true });
      for (const excluded of HEADLESS_UI_BOUND_EXCLUDED) {
        expect(names).not.toContain(excluded);
      }
    }
  });

  it('极简工具面 parity：desktop registry（applyMinimalToolProfile）与 catalog（toolProfile=minimal）逐 mode 一致', () => {
    for (const testCase of CASES) {
      const desktop = desktopMinimalNames(testCase);
      const catalog = buildHeadlessToolDefinitions({ ...testCase, toolProfile: 'minimal' })
        .map((tool) => tool.name)
        .sort();
      expect(catalog).toEqual(desktop);
      // 差异只允许是已登记的 UI-bound 排除项（headless 本就不含 app/browser）。
      const omitted = desktop.filter((name) => !catalog.includes(name));
      expect(omitted.every((name) => HEADLESS_UI_BOUND_OMISSION_UNIVERSE.has(name))).toBe(true);
    }
  });

  it('极简 + Agent = 恰好 7 项 allowlist，无 skill/git/lsp/app/todo', () => {
    const names = buildHeadlessToolDefinitions({
      mode: 'agent',
      multimodalEnabled: false,
      toolProfile: 'minimal',
    }).map((tool) => tool.name).sort();
    expect(names).toEqual([...MINIMAL_AGENT_TOOLS].sort());
  });

  it('default profile 与极简互不影响：default = 非极简的补集语义（含 git/lsp/todo 等）', () => {
    const defaultNames = buildHeadlessToolDefinitions({
      mode: 'agent',
      multimodalEnabled: false,
    }).map((tool) => tool.name);
    expect(defaultNames).toContain('git');
    expect(defaultNames).toContain('todo');
    expect(defaultNames).toContain('lsp');
  });
});

function desktopVisibleTools(testCase: Case) {
  const inner: ToolRegistry = isReadOnlyMode(testCase.mode)
    ? new FilteringToolRegistry(allowToolForReadOnlyMode, readOnlyModeBlockMessage)
    : new ToolRegistry();
  registerWorkspaceTools(inner, '/tmp/ws', undefined, undefined, {
    mode: testCase.mode,
    multimodalEnabled: testCase.multimodalEnabled,
    sessionId: 's1',
  });
  registerTodoListTools(inner, 's1');
  return inner.getLlmTools();
}
