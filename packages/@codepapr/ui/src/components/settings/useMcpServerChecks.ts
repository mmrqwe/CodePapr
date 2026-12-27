import { errorMessage } from '@codepapr/common';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useAgentStore } from '../../store/agentStore';
import {
  disconnectAllMcpServers,
  disconnectMcpServer,
  listMcpServerStatus,
  loadMcpToolDefinitions,
  previewMcpDraft,
  testMcpServer,
} from '../../tools/mcpTools';
import { normalizeMcpSettings, type McpServerConfig, type McpServerStatus, type McpSettings } from '../../utils/mcpTypes';
import type { Lang } from '../../utils/i18n';
import { confirmMcpCredentialReuse } from './mcpSettingsDraft';

const empty = { message: '', tools: [] as string[], errors: [] as string[] };
type Action = 'test' | 'refresh' | 'disconnect' | 'disconnectAll';

export function useMcpServerChecks(local: McpSettings, active: McpServerConfig | undefined, lang: Lang | undefined,
  copy: { mcpGloballyDisabled: string; empty: string; preview: string; toolCount: string; failed: string; disconnected: string }) {
  const [result, setResult] = useState(empty);
  const [serverStatus, setServerStatus] = useState<McpServerStatus[]>([]);
  const [busy, setBusy] = useState<Action | null>(null);
  const request = useRef<symbol | null>(null);
  const statusQuery = useRef<symbol | null>(null);

  // 未保存的 URL、参数、凭据不参与查询或断开正式连接。
  const refreshStatus = useCallback(async () => {
    const id = Symbol();
    statusQuery.current = id;
    try {
      const data = await listMcpServerStatus(useAgentStore.getState().settings.mcp);
      if (id === statusQuery.current && Array.isArray(data)) setServerStatus(data);
    } catch (err) {
      if (id === statusQuery.current) setResult({ ...empty, errors: [errorMessage(err)] });
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
    return () => { statusQuery.current = null; };
  }, [refreshStatus]);

  useEffect(() => {
    setBusy(null);
    setResult(empty);
    return () => { request.current = null; };
  }, [active, local.enabled, local.exposeTools]);

  const run = async (action: Action) => {
    if (request.current || !active) return;
    const saved = useAgentStore.getState().settings.mcp;
    const checking = action === 'test' || action === 'refresh';
    if (action === 'refresh' && (!local.enabled || !local.exposeTools)) {
      setResult({ ...empty, message: copy.mcpGloballyDisabled });
      return;
    }
    if (checking && !active.enabled) {
      setResult({ ...empty, message: copy.empty });
      return;
    }
    const draft = normalizeMcpSettings(local);
    const preview = checking && JSON.stringify(draft) !== JSON.stringify(saved);
    if (preview && !confirmMcpCredentialReuse(saved, { ...local, servers: [active] }, lang)) return;

    const id = Symbol();
    request.current = id;
    setBusy(action);
    setResult(empty);
    try {
      let next = empty;
      if (preview) {
        // mcp_list_tools 会替换正式连接，草稿只能使用临时连接。
        const response = await previewMcpDraft(draft, active.id);
        const tools = response.tools.map(tool => `${tool.displayName} — ${tool.description}`);
        const errors = response.errors.map(err => err.message);
        next = {
          message: errors.length ? copy.failed : `${copy.preview} · ${tools.length} ${copy.toolCount}`,
          tools, errors,
        };
      } else if (action === 'test') {
        const response = await testMcpServer(saved, active.id);
        next = { ...empty, message: `${response.success ? '✓' : '✗'} ${response.serverName}: ${response.message}` };
      } else if (action === 'refresh') {
        const response = await loadMcpToolDefinitions(saved, { refresh: true });
        const tools = response.definitions
          .filter((_, index) => response.toolMappings[index]?.serverId === active.id)
          .map(tool => `${tool.name} — ${tool.description}`);
        const errors = response.errors.map(err => `${err.serverId}: ${err.message}`);
        next = { message: errors.length ? copy.failed : `${tools.length} ${copy.toolCount}`, tools, errors };
      } else {
        const count = action === 'disconnectAll'
          ? await disconnectAllMcpServers()
          : await disconnectMcpServer(saved, active.id);
        next = { ...empty, message: `${copy.disconnected} · ${count}` };
      }
      if (id !== request.current) return;
      setResult(next);
      if (!preview) await refreshStatus();
    } catch (err) {
      if (id === request.current) setResult({ ...empty, message: copy.failed, errors: [errorMessage(err)] });
    } finally {
      if (id === request.current) {
        request.current = null;
        setBusy(null);
      }
    }
  };

  return { ...result, busy, run, serverStatus, refreshStatus };
}
