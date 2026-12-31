import { EditHistory, ToolRegistry } from '@codepapr/core';
import { invoke } from '@tauri-apps/api/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgent } from '../store/internals/agentFactory';
import { shouldUseSidecarAgentRuntime } from '../store/internals/providerFactory';
import { normalizeSettings } from '../store/internals/settingsNormalizer';
import { registerWorkspaceTools } from '../tools/workspaceTools';
import { buildAgentRuntimeSystemPrompt } from '../utils/runtimeSystemPrompt';
import { MockWorker, useWorkerAgentFixture } from './__test-utils__/workerAgent';

vi.mock('../buildFlavor', () => ({ IS_LITE: true }));
vi.mock('../../../core/src/tool/workspace/languageToolsEnabled', () => ({ LANGUAGE_TOOLS_ENABLED: false }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

describe('Lite workspace', () => {
  useWorkerAgentFixture();
  beforeEach(() => { vi.mocked(invoke).mockReset(); });

  it.each(['agent', 'app', 'plan', 'ask'] as const)('uses the Worker and text tools in %s mode', mode => {
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
    vi.stubGlobal('localStorage', { getItem: () => 'sidecar' });
    const settings = normalizeSettings({ apiKey: 'fixture' });
    const prompt = buildAgentRuntimeSystemPrompt(settings, mode, '/project');
    const agent = createAgent(settings, 'lite', '/project', [], { systemPrompt: prompt }, { mode });
    try {
      expect(shouldUseSidecarAgentRuntime()).toBe(false);
      expect(MockWorker.instances).toHaveLength(1);
      const init = MockWorker.instances[0].messages.find(message => message.type === 'init')!;
      const tools = init.payload.toolDefinitions;
      expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining(['list', 'read', 'grep', 'glob', 'git']));
      expect(tools.find(tool => tool.name === 'grep')?.parameters.properties).not.toHaveProperty('semantic');
      expect(JSON.stringify(tools)).not.toMatch(/\blsp(?:_edit)?\b|diagnostics|\bAST\b|语义检索|语言服务器/i);
      expect(prompt).not.toMatch(/\[(?:lsp|lsp_edit|diagnostics)\]/);
      if (mode === 'agent') {
        expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining(['write', 'edit', 'patch', 'bash']));
        expect(prompt).toContain('[bash]');
      }
    } finally {
      agent.destroy();
    }
  });

  it('omits language handlers and accepts explicit shell commands and legacy text queries', async () => {
    const registry = new ToolRegistry();
    registerWorkspaceTools(registry, '/project');
    for (const name of [
      'lsp', 'lsp_edit', 'diagnostics', 'workspace_lsp_diagnostics', 'workspace_project_diagnostics',
      'workspace_workspace_symbol', 'workspace_symbol_definition', 'workspace_rename_symbol',
    ]) expect(registry.hasHandler(name)).toBe(false);

    vi.mocked(invoke).mockImplementation(async method => {
      if (method === 'list_workspace_files') return { entries: [{ path: 'a.ts', bytes: 5 }] };
      if (method === 'read_text_file') return { content: 'abc\nhello\nxyz', totalLines: 3 };
      if (method === 'search_workspace_text') return { matches: [] };
      if (method === 'classify_dangerous_command') return { verdict: 'allow' };
      if (method === 'run_workspace_shell_command') return { status: 0 };
      throw new Error(method);
    });
    await registry.execute('list', {});
    await expect(registry.execute('read', { relativePath: 'a.ts', symbol: 'hello' })).resolves.toMatchObject({
      note: expect.stringContaining('文本搜索'),
    });
    await expect(registry.execute('grep', { query: 'hello', relativePath: 'a.ts', semantic: true }))
      .resolves.toEqual({ matches: [] });
    await expect(registry.execute('bash', { command: 'npm test' })).resolves.toEqual({ status: 0 });
    expect(vi.mocked(invoke).mock.calls.map(([method]) => method)).toEqual([
      'list_workspace_files', 'read_text_file', 'search_workspace_text',
      'classify_dangerous_command', 'run_workspace_shell_command',
    ]);
  });

  it.each(['write', 'edit', 'patch'])('verifies %s on disk and records undo without syntax or diagnostics', async name => {
    let content = 'old';
    const relativePath = 'a.ts';
    vi.mocked(invoke).mockImplementation(async (method, raw) => {
      if (method === 'write_text_file') content = (raw as { content: string }).content;
      return { path: relativePath, content, bytes: content.length };
    });
    const registry = new ToolRegistry();
    const history = new EditHistory();
    registerWorkspaceTools(registry, '/project', history);
    const patch = { relativePath, search: 'old', replace: 'new' };
    const args = name === 'write' ? { relativePath, content: 'new' }
      : name === 'edit' ? patch : { patches: [patch] };
    const result = await registry.execute(name, args);
    expect(content).toBe('new');
    expect(history.undoDepth).toBe(1);
    expect(JSON.stringify(result)).not.toMatch(/diagnostics|LSP|AST/);
    const methods = vi.mocked(invoke).mock.calls.map(([method]) => method);
    expect(methods.slice(-2)).toEqual(['write_text_file', 'read_text_file']);
    expect(new Set(methods)).toEqual(new Set(['read_text_file', 'write_text_file']));
  });
});
