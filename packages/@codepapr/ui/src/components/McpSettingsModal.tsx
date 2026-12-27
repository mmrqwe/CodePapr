import { errorMessage } from '@codepapr/common';
import { cloneElement, useEffect, useId, useRef, useState, type ReactElement } from 'react';
import { useAgentStore } from '../store/agentStore';
import {
  createBlankMcpServer,
  createDefaultMcpSettings,
  MCP_LIMITS,
  type McpServerConfig,
  type McpSettings,
} from '../utils/mcpTypes';
import { queueSettingsFormSave } from '../utils/settingsFormStorage';
import { useUnsavedDraft } from '../hooks/useUnsavedDraft';
import { getTranslation, type Lang } from '../utils/i18n';
import { SettingsConfirmButton } from './settings/SettingsConfirmButton';
import { IntegerSettingField } from './settings/IntegerSettingField';
import { mcpSettingsCopy as copy } from './settings/mcpSettingsCopy';
import { useSettingsDialog } from './settings/useSettingsDialog';
import { useMcpServerChecks } from './settings/useMcpServerChecks';
import { confirmMcpCredentialReuse, saveSettingsAndSyncMcp } from './settings/mcpSettingsDraft';

const presets = createDefaultMcpSettings().servers;

function getServerHint(server: McpServerConfig, c: ReturnType<typeof copy>): string {
  if (server.description) return server.description;
  if (server.id === 'search' && server.transport === 'stdio' && !server.env.trim() && /(?:^|\s)duckduckgo-mcp-server(?:@\S+)?(?:\s|$)/.test(server.args)) return c.searchHint;
  if (server.id === 'postgres' && server.transport === 'stdio' && /(?:^|\s)@modelcontextprotocol\/server-postgres(?:@\S+)?(?:\s|$)/.test(server.args)) return c.postgresHint;
  if (server.category === 'database') return c.dbHint;
  return c.customHint;
}

function panelClass(active: boolean): string {
  return `rounded-2xl border px-4 py-4 transition-colors ${
    active ? 'border-info-bg bg-info-bg' : 'border-line bg-base'
  }`;
}

function Field({ label, children, hint, warning }: {
  label: string; children: ReactElement<{ id?: string }>; hint?: string; warning?: string;
}) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-xs font-semibold uppercase tracking-[0.15em] text-fg-muted">{label}</label>
      {cloneElement(children, { id })}
      {warning && <p className="mt-1 text-[10px] leading-relaxed text-warn">{warning}</p>}
      {hint && <p className="mt-1 text-[10px] leading-relaxed text-fg-dim">{hint}</p>}
    </div>
  );
}

function updateServer(servers: McpServerConfig[], id: string, patch: Partial<McpServerConfig>): McpServerConfig[] {
  return servers.map((server) => (server.id === id ? { ...server, ...patch } : server));
}

export interface McpSettingsPanelProps {
  value: McpSettings;
  onChange: (next: McpSettings) => void;
  onOpenMarket?: () => void;
  lang?: Lang;
  /** 设置分页内显示标题说明；独立弹窗已有页头时关闭。 */
  showIntro?: boolean;
}

export function McpSettingsPanel({
  value,
  onChange,
  onOpenMarket,
  lang,
  showIntro = true,
}: McpSettingsPanelProps) {
  const storeLang = useAgentStore((state) => state.settings.lang);
  const c = copy(lang ?? storeLang);
  const t = getTranslation(lang ?? storeLang);
  const local = value;
  const [activeId, setActiveId] = useState(local.servers[0]?.id ?? '');
  const previous = useRef(local.servers);
  useEffect(() => {
    // 从市场添加后直接显示该服务，方便填写必需的认证信息。
    if (local.servers.length > previous.current.length) {
      const oldIds = new Set(previous.current.map(server => server.id));
      const added = local.servers.find(server => !oldIds.has(server.id));
      if (added) setActiveId(added.id);
    } else if (!local.servers.some(server => server.id === activeId)) {
      setActiveId(local.servers[0]?.id ?? '');
    }
    previous.current = local.servers;
  }, [activeId, local.servers]);

  const activeServer = local.servers.find((server) => server.id === activeId) ?? local.servers[0];
  const preset = presets.find(server => server.id === activeServer?.id);
  const { busy, run, tools, errors, message, serverStatus, refreshStatus } =
    useMcpServerChecks(local, activeServer, lang ?? storeLang, c);
  const enabledCount = local.servers.filter((server) => server.enabled).length;
  const connectedCount = serverStatus.filter((server) => server.connected).length;
  const activeStatus = serverStatus.find((server) => server.serverId === activeServer?.id);

  // 编辑时保留空格和未完成的输入。保存或预览时再按最终格式归一化。
  const update = (patch: Partial<McpSettings>) => onChange({ ...local, ...patch });
  const patchServer = (id: string, patch: Partial<McpServerConfig>) =>
    update({ servers: updateServer(local.servers, id, patch) });
  const timeout = activeServer && (
    <IntegerSettingField key={activeServer.id} label={c.timeout} {...MCP_LIMITS.timeoutSeconds}
      value={activeServer.timeoutSeconds} change={timeoutSeconds => patchServer(activeServer.id, { timeoutSeconds })}
    />
  );
  const addServer = () => update({ servers: [...local.servers, createBlankMcpServer()] });
  const removeServer = (id: string) => {
    if (preset) update({ servers: local.servers.map(server => server.id === id ? preset : server) });
    else update({ servers: local.servers.filter(server => server.id !== id) });
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {showIntro && (
        <div className="flex-shrink-0 border-b border-line px-5 py-3 [@media(max-height:540px)]:py-1">
          <div className="flex items-center gap-2">
            <span className="rounded-lg border border-info-bg bg-info-bg px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.18em] text-info">rmcp</span>
            <h3 className="text-sm font-semibold text-fg">{c.title}</h3>
          </div>
          <p className="mt-1 text-xs text-fg-muted">{c.desc}</p>
        </div>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-[min(36%,340px)_minmax(0,1fr)] overflow-hidden">
          <aside className="min-h-0 overflow-y-auto border-r border-line bg-base p-4 max-lg:p-3">
            <div className={panelClass(local.enabled)}>
              <h3 className="mb-3 text-xs font-semibold uppercase tracking-[0.18em] text-fg-muted">{c.global}</h3>
              <label className="mb-3 flex cursor-pointer items-start gap-3">
                <input type="checkbox" checked={local.enabled} onChange={(event) => update({ enabled: event.target.checked })} className="mt-0.5 h-5 w-5 rounded accent-info" />
                <span className="text-sm font-medium text-fg">{c.enabled}</span>
              </label>
              <label className="mb-4 flex cursor-pointer items-start gap-3">
                <input type="checkbox" checked={local.exposeTools} onChange={(event) => update({ exposeTools: event.target.checked })} className="mt-0.5 h-5 w-5 rounded accent-info" />
                <span className="text-sm font-medium text-fg">{c.expose}</span>
              </label>
              <IntegerSettingField label={c.resultLimit} {...MCP_LIMITS.resultMaxBytes}
                value={local.resultMaxBytes} change={resultMaxBytes => update({ resultMaxBytes })}
              />
              <div className="mt-4 grid grid-cols-2 gap-2 text-xs">
                <div className="rounded-xl border border-line bg-base px-3 py-2">
                  <div className="text-fg-muted">{c.enabledServers}</div>
                  <div className="mt-1 font-semibold text-fg">{enabledCount}</div>
                </div>
                <div className="rounded-xl border border-line bg-base px-3 py-2">
                  <div className="text-fg-muted">{c.connected}</div>
                  <div className="mt-1 font-semibold text-info">{connectedCount}</div>
                </div>
              </div>
              <div className="mt-3 flex gap-2">
                <button onClick={refreshStatus} className="flex-1 rounded-lg border border-line px-2.5 py-1.5 text-[10px] font-medium text-fg-soft hover:border-info-bg hover:text-info">{c.refreshStatus}</button>
                <button disabled={!!busy} onClick={() => run('disconnectAll')} className="flex-1 rounded-lg border border-danger-bg px-2.5 py-1.5 text-[10px] font-medium text-danger hover:bg-danger-bg">{c.disconnect}</button>
              </div>
            </div>

            <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-[0.18em] text-fg-muted">{c.servers}</h3>
              <div className="flex items-center gap-2">
                {onOpenMarket && (
                  <button onClick={onOpenMarket} className="rounded-lg border border-purple-500/30 px-2.5 py-1.5 text-[10px] font-medium text-purple-200 hover:bg-purple-500/10">{c.browseMarket}</button>
                )}
                <button onClick={addServer} className="rounded-lg border border-info-bg px-2.5 py-1.5 text-[10px] font-medium text-info hover:bg-info-bg">{c.add}</button>
              </div>
            </div>

            <div className="mt-3 space-y-2">
              {local.servers.map((server) => (
                <button
                  key={server.id}
                  type="button"
                  aria-current={activeServer?.id === server.id || undefined}
                  onClick={() => setActiveId(server.id)}
                  className={`w-full rounded-xl border px-3 py-3 text-left transition-colors ${
                    activeServer?.id === server.id
                      ? 'border-info-bg bg-info-bg text-fg'
                      : 'border-line bg-base text-fg-muted hover:border-line-strong hover:text-fg'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-semibold">{server.name}</span>
                    <span className={`h-2.5 w-2.5 rounded-full ${server.enabled ? 'bg-ok' : 'bg-slate-600'}`} />
                  </div>
                  <div className="mt-1 text-[10px] uppercase tracking-[0.14em] text-fg-dim">{server.category} · {server.transport}</div>
                </button>
              ))}
            </div>
          </aside>

          <main className="min-h-0 overflow-y-auto p-6 max-lg:p-3 [overflow-wrap:anywhere]">
            {activeServer ? (
              <div className="space-y-5">
                <div className="rounded-2xl border border-line bg-base px-5 py-5">
                  <div className="mb-5 flex items-start justify-between gap-4">
                    <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-3">
                      <input type="checkbox" checked={activeServer.enabled} onChange={(event) => patchServer(activeServer.id, { enabled: event.target.checked })} className="mt-0.5 h-5 w-5 shrink-0 rounded accent-info" />
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <div className="text-sm font-semibold text-fg">{activeServer.name}</div>
                          <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${activeStatus?.connected ? 'bg-ok-bg text-ok' : 'bg-slate-700/50 text-fg-muted'}`}>
                            {activeStatus?.connected ? c.connected : c.disconnected}
                          </span>
                        </div>
                        <p className="mt-1 text-xs text-fg-muted">{getServerHint(activeServer, c)}</p>
                      </div>
                    </label>
                    <SettingsConfirmButton key={activeServer.id} t={t} title={preset ? c.reset : c.remove}
                      warning={(preset ? t.settingsResetMcpPreset : t.settingsRemoveMcp)
                        .replace('{name}', () => activeServer.name.trim() || preset?.name || activeServer.id)}
                      confirmLabel={preset ? t.settingsResetConfirm : c.remove}
                      onApply={() => removeServer(activeServer.id)}
                      className="shrink-0 whitespace-nowrap rounded-lg border border-danger-bg px-3 py-2 text-xs text-danger hover:bg-danger-bg"
                    />
                  </div>

                  <div className="mb-4 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => run('test')}
                      disabled={!activeServer.enabled || !!busy}
                      className="rounded-lg border border-info-bg bg-info-bg px-3 py-1.5 text-xs font-medium text-info transition-colors hover:bg-info-bg disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {busy === 'test' ? c.testingServer : c.testServer}
                    </button>
                    <button
                      type="button"
                      onClick={() => run('disconnect')}
                      disabled={!activeStatus?.connected || !!busy}
                      className="rounded-lg border border-warn-bg bg-warn-bg px-3 py-1.5 text-xs font-medium text-warn transition-colors hover:bg-warn-bg disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {c.disconnectServer}
                    </button>
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    <Field label="ID">
                      <input value={activeServer.id} disabled className="w-full rounded-xl border border-line bg-base px-3 py-2 text-sm text-fg-muted" />
                    </Field>
                    <Field label={c.name}>
                      <input value={activeServer.name} onChange={(event) => patchServer(activeServer.id, { name: event.target.value })} className="w-full rounded-xl border border-line bg-base px-3 py-2 text-sm text-fg focus:border-info focus:outline-none" />
                    </Field>
                    <Field label={c.transport}>
                      <select value={activeServer.transport} onChange={(event) => patchServer(activeServer.id, { transport: event.target.value as McpServerConfig['transport'] })} className="w-full rounded-xl border border-line bg-base px-3 py-2 text-sm text-fg focus:border-info focus:outline-none">
                        <option value="stdio">stdio</option>
                        <option value="sse">sse</option>
                        <option value="streamable-http">streamable-http</option>
                      </select>
                    </Field>
                    <Field label={c.category}>
                      <select value={activeServer.category} onChange={(event) => patchServer(activeServer.id, { category: event.target.value as McpServerConfig['category'] })} className="w-full rounded-xl border border-line bg-base px-3 py-2 text-sm text-fg focus:border-info focus:outline-none">
                        <option value="search">{c.search}</option>
                        <option value="database">{c.database}</option>
                        <option value="custom">{c.custom}</option>
                      </select>
                    </Field>
                  </div>
                </div>

                <div className="rounded-2xl border border-line bg-base px-5 py-5">
                  {activeServer.transport === 'stdio' ? (
                    <>
                      <div className="grid grid-cols-2 gap-4">
                        <Field label={c.command}>
                          <input value={activeServer.command} onChange={(event) => patchServer(activeServer.id, { command: event.target.value })} placeholder="npx / uvx / python" className="w-full rounded-xl border border-line bg-base px-3 py-2 text-sm text-fg focus:border-info focus:outline-none" />
                        </Field>
                        {timeout}
                      </div>
                      <div className="mt-4">
                        <Field label={c.args}>
                          <input value={activeServer.args} onChange={(event) => patchServer(activeServer.id, { args: event.target.value })} className="w-full rounded-xl border border-line bg-base px-3 py-2 text-sm text-fg focus:border-info focus:outline-none" />
                        </Field>
                      </div>
                      <div className="mt-4">
                        <Field label={c.env} hint={c.envHint}>
                          <textarea value={activeServer.env} onChange={(event) => patchServer(activeServer.id, { env: event.target.value })} rows={4} className="w-full resize-none rounded-xl border border-line bg-base px-3 py-2 font-mono text-xs text-fg focus:border-info focus:outline-none" />
                        </Field>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="grid grid-cols-2 gap-4">
                        <Field label={c.url} hint={activeServer.transport === 'sse' ? 'SSE endpoint URL' : 'Streamable HTTP endpoint URL'}>
                          <input value={activeServer.url} onChange={(event) => patchServer(activeServer.id, { url: event.target.value })} placeholder="https://example.com/mcp" className="w-full rounded-xl border border-line bg-base px-3 py-2 text-sm text-fg focus:border-info focus:outline-none" />
                        </Field>
                        {timeout}
                      </div>
                      <div className="mt-4">
                        <Field label={c.headers} hint={c.headersHint}>
                          <textarea value={activeServer.headers} onChange={(event) => patchServer(activeServer.id, { headers: event.target.value })} rows={4} placeholder={'Authorization: Bearer token\nX-API-Key: key'} className="w-full resize-none rounded-xl border border-line bg-base px-3 py-2 font-mono text-xs text-fg focus:border-info focus:outline-none" />
                        </Field>
                      </div>
                    </>
                  )}
                </div>

                <div className="rounded-2xl border border-line bg-base px-5 py-5">
                  <div className="grid grid-cols-2 gap-4">
                    <Field label={c.allowed} hint={c.allowedHint}>
                      <input value={activeServer.allowedTools} onChange={(event) => patchServer(activeServer.id, { allowedTools: event.target.value })} placeholder="query,search*,list*" className="w-full rounded-xl border border-line bg-base px-3 py-2 text-sm text-fg focus:border-info focus:outline-none" />
                    </Field>
                    <Field label={c.denied} hint={c.deniedHint}>
                      <input value={activeServer.deniedTools} onChange={(event) => patchServer(activeServer.id, { deniedTools: event.target.value })} placeholder="delete*,drop*,truncate*" className="w-full rounded-xl border border-line bg-base px-3 py-2 text-sm text-fg focus:border-info focus:outline-none" />
                    </Field>
                    <Field label={c.forceMutating} hint={c.forceMutatingHint}>
                      <input value={activeServer.forceMutating} onChange={(event) => patchServer(activeServer.id, { forceMutating: event.target.value })} placeholder="do_delete,execute*" className="w-full rounded-xl border border-line bg-base px-3 py-2 text-sm text-fg focus:border-info focus:outline-none" />
                    </Field>
                    <Field label={c.forceReadonly} hint={c.forceReadonlyHint}>
                      <input value={activeServer.forceReadonly} onChange={(event) => patchServer(activeServer.id, { forceReadonly: event.target.value })} placeholder="create_report*,run_query" className="w-full rounded-xl border border-line bg-base px-3 py-2 text-sm text-fg focus:border-info focus:outline-none" />
                    </Field>
                    <Field label={c.permission} hint={c.permissionHint}
                      warning={activeServer.permissionMode === 'dangerous' ? c.dangerousNote : undefined}>
                      <select value={activeServer.permissionMode} onChange={(event) => patchServer(activeServer.id, { permissionMode: event.target.value as McpServerConfig['permissionMode'] })} className="w-full rounded-xl border border-line bg-base px-3 py-2 text-sm text-fg focus:border-info focus:outline-none">
                        <option value="read-only">{c.readOnly}</option>
                        <option value="read-write">{c.readWrite}</option>
                        <option value="dangerous">{c.dangerous}</option>
                      </select>
                    </Field>
                    <label
                      className="mt-6 flex cursor-pointer items-start gap-3 rounded-xl border border-line bg-base px-3 py-2"
                    >
                      <input
                        type="checkbox"
                        checked={activeServer.requireConfirmation || activeServer.permissionMode === 'dangerous'}
                        disabled={activeServer.permissionMode === 'dangerous'}
                        onChange={(event) => patchServer(activeServer.id, { requireConfirmation: event.target.checked })}
                        className="mt-0.5 h-5 w-5 rounded accent-info"
                      />
                      <div>
                        <span className="text-sm text-fg">{c.confirmationLabel}</span>
                        <p className="mt-0.5 text-[10px] leading-relaxed text-fg-dim">{c.confirmationHint}</p>
                      </div>
                    </label>
                  </div>
                </div>

                <div className="rounded-2xl border border-line bg-base px-5 py-5">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <h3 className="text-sm font-semibold text-fg">{c.discovered}</h3>
                      <p role={errors.length ? 'alert' : 'status'} className="mt-1 text-xs text-fg-muted">{message || c.empty}</p>
                    </div>
                    <button onClick={() => run('refresh')} disabled={!!busy} className="rounded-xl border border-info-bg bg-info-bg px-4 py-2 text-xs font-semibold text-info transition-colors hover:bg-info-bg disabled:cursor-not-allowed disabled:opacity-60">
                      {busy === 'refresh' ? c.testing : c.test}
                    </button>
                  </div>
                  {(tools.length > 0 || errors.length > 0) && (
                    <div className="mt-4 grid grid-cols-2 gap-4">
                      <div className="max-h-52 overflow-y-auto rounded-xl border border-line bg-base p-3">
                        {tools.map((tool) => <div key={tool} className="mb-2 break-all text-xs leading-relaxed text-fg-soft">{tool}</div>)}
                      </div>
                      <div className="max-h-52 overflow-y-auto rounded-xl border border-line bg-base p-3">
                        <div className="mb-2 text-xs font-semibold text-fg-muted">{c.errors}</div>
                        {errors.length === 0 ? <div className="text-xs text-ok">OK</div> : errors.map((error) => <div key={error} className="mb-2 break-all text-xs leading-relaxed text-danger">{error}</div>)}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            ) : null}
          </main>
        </div>
    </div>
  );
}

export function McpSettingsModal({ onClose, onOpenMarket }: { onClose: () => void; onOpenMarket?: () => void }) {
  const lang = useAgentStore(state => state.settings.lang);
  const c = copy(lang);
  const [local, setLocal] = useState(() => useAgentStore.getState().settings.mcp);
  const initial = useRef(local);
  const retryRefresh = useRef(false);
  const hasChanges = () => local !== initial.current && JSON.stringify(initial.current) !== JSON.stringify(local);
  useUnsavedDraft(hasChanges);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const busy = useRef(false);
  const { titleId, dialogProps } = useSettingsDialog(() => { if (!busy.current) onClose(); });

  const save = async () => {
    if (busy.current) return;
    const changed = hasChanges();
    if (!changed && !retryRefresh.current) return onClose();
    if (changed && !confirmMcpCredentialReuse(initial.current, local, lang)) return;
    busy.current = true;
    setSaving(true);
    setSaveError('');
    try {
      let warning = '';
      await queueSettingsFormSave(async () => {
        warning = await saveSettingsAndSyncMcp(changed ? { mcp: local } : {}, retryRefresh.current);
      });
      initial.current = useAgentStore.getState().settings.mcp;
      retryRefresh.current = !!warning;
      if (warning) {
        setLocal(initial.current);
        setSaveError(warning);
      } else onClose();
    } catch (err) {
      setSaveError(errorMessage(err));
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex select-none items-center justify-center bg-overlay p-4 backdrop-blur-sm animate-fade-in">
      <div {...dialogProps} className="flex h-[92vh] w-[min(96vw,1280px)] flex-col overflow-hidden rounded-3xl border border-line bg-raised shadow-2xl">
        <div className="flex items-start justify-between border-b border-line px-7 py-5">
          <div>
            <div className="flex items-center gap-2">
              <span className="rounded-lg border border-info-bg bg-info-bg px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.18em] text-info">rmcp</span>
              <h2 id={titleId} className="text-lg font-semibold text-fg">{c.title}</h2>
            </div>
            <p className="mt-1 text-sm text-fg-muted">{c.desc}</p>
          </div>
          <button disabled={saving} onClick={onClose} aria-label={c.cancel} title={c.cancel} className="text-2xl leading-none text-fg-muted hover:text-fg-soft">×</button>
        </div>
        <fieldset disabled={saving} className="flex min-h-0 min-w-0 flex-1 flex-col">
          <McpSettingsPanel
            value={local}
            onChange={setLocal}
            onOpenMarket={onOpenMarket}
            lang={lang}
            showIntro={false}
          />
        </fieldset>
        {saveError && <p role="alert" className="px-7 py-2 text-sm text-danger">{saveError}</p>}
        <div className="flex items-center justify-end gap-3 border-t border-line px-7 py-4">
          <button disabled={saving} onClick={onClose} className="rounded-xl border border-line px-4 py-2 text-sm text-fg-muted hover:text-fg">{c.cancel}</button>
          <button disabled={saving} onClick={save} className="rounded-xl border border-info-bg bg-info-bg px-4 py-2 text-sm font-semibold text-info hover:bg-info-bg">{c.save}</button>
        </div>
      </div>
    </div>
  );
}
