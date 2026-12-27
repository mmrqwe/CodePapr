import { useAgentStore, type Settings } from '../../store/agentStore';
import { syncMcpSettings } from '../../tools/mcpTools';
import { parseMcpHeaders, parseMcpEnv, splitMcpArgs, type McpSettings } from '../../utils/mcpTypes';
import type { Lang } from '../../utils/i18n';

function retainsValue(previous: Record<string, string>, next: Record<string, string>) {
  const old = new Set(Object.values(previous).filter(Boolean));
  return Object.values(next).some(value => old.has(value));
}

// 部分服务把认证数据写在参数或 URL 里，例如 --token、?api_key= 与数据库连接串。
const credentialKey = /(?:auth(?:orization)?|key|pass(?:word|wd)?|secret|signature|token)$/i;
function inlineCredentials(args: string[]): string[] {
  const found: string[] = [];
  for (const [index, arg] of args.entries()) {
    const equal = arg.indexOf('=');
    const option = equal < 0 ? arg : arg.slice(0, equal);
    if (option.startsWith('-') && credentialKey.test(option)) {
      const value = equal < 0 ? args[index + 1] : arg.slice(equal + 1);
      if (value) found.push(value);
    }
    if (!arg.includes('://')) continue;
    try {
      const url = new URL(arg.replace(/^--?[^=]+=\s*/, ''));
      if (url.password) found.push(url.password);
      url.searchParams.forEach((value, key) => { if (value && credentialKey.test(key)) found.push(value); });
    } catch { /* 未完成的网址不参与参数比较。 */ }
  }
  return found;
}

function reusesCredential(before: string[], after: string[]) {
  const previous = new Set(inlineCredentials(before));
  return inlineCredentials(after).some(value => previous.has(value));
}

/** 仅在实际保存或主动测试前确认。弹窗不显示 URL、参数或凭据。 */
export function confirmMcpCredentialReuse(before: McpSettings, next: McpSettings, lang?: Lang): boolean {
  const changed = next.servers.some(server => {
    const previous = before.servers.find(item => item.id === server.id);
    if (!previous) return false;
    const switched = server.transport !== previous.transport;
    if (server.transport === 'stdio') {
      const commandChanged = previous.command.trim() !== server.command.trim();
      const oldArgs = splitMcpArgs(previous.args);
      const args = splitMcpArgs(server.args);
      const argsChanged = JSON.stringify(oldArgs) !== JSON.stringify(args);
      return (switched || commandChanged || argsChanged) &&
        (retainsValue(parseMcpEnv(previous.env), parseMcpEnv(server.env)) ||
          reusesCredential(oldArgs, args) ||
          (commandChanged && !argsChanged && !!previous.args.trim()));
    }
    return (switched || server.url.trim() !== previous.url.trim()) &&
      (retainsValue(parseMcpHeaders(previous.headers), parseMcpHeaders(server.headers)) ||
        reusesCredential([previous.url], [server.url]));
  });
  if (!changed) return true;
  const text = lang === 'en'
    ? 'The MCP destination or launch command changed. Reuse existing headers, environment values or arguments with the new target?'
    : lang === 'zh-TW'
      ? 'MCP 目標或啟動命令已變更。要向新目標傳送原有的請求標頭、環境變數或參數嗎？'
      : 'MCP 目标或启动命令已更改。要向新目标传递原有的请求头、环境变量或参数吗？';
  return window.confirm(text);
}

/** 保存失败时保留当前连接。只有成功落盘后，才让宿主按最新配置回收旧连接。 */
export async function saveSettingsAndSyncMcp(changes: Partial<Settings>, retryRefresh = false): Promise<string> {
  // A failed refresh may follow a successful commit. Never replay that snapshot
  // over newer settings when the user retries without making further edits.
  if (Object.keys(changes).length) await useAgentStore.getState().saveSettingsDraft(changes);
  if (!changes.mcp && !retryRefresh) return '';
  const { settings } = useAgentStore.getState();
  try {
    await syncMcpSettings(settings.mcp);
    return '';
  } catch {
    return settings.lang === 'en' ? 'Settings saved. MCP connections could not be refreshed. Retry saving or restart the app.'
      : settings.lang === 'zh-TW' ? '設定已儲存，但 MCP 連線更新失敗。請重試儲存或重新啟動應用程式。'
      : '设置已保存，但 MCP 连接更新失败。请重试保存或重启应用。';
  }
}
