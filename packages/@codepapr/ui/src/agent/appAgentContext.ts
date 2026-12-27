import { buildSkillsSection } from '@codepapr/core';
import { agentToolsFor, legacyLevelToAccess } from '../papr/levelGrants';
import { parseMcpToolName, sanitizeMcpToolPart } from '../utils/mcpTypes';
import type { AgentWorkerInitPayload, AppAgentPayload, AppAgentRequestContext } from './agentWorkerProtocol';

export function appAgentAccess(payload: AppAgentPayload) {
  const legacy = payload.level === undefined ? undefined : legacyLevelToAccess(payload.level);
  return {
    local: payload.local ?? legacy?.local ?? 'none',
    network: payload.network ?? legacy?.network ?? false,
  };
}

/** Stdio MCP servers are local processes, even when the App can use the network. */
export function appAgentAllowsMcpTool(
  toolName: string,
  local: 'none' | 'read' | 'write',
  localStdioServerIds: ReadonlySet<string>,
): boolean {
  if (local !== 'none') return true;
  const parsed = parseMcpToolName(toolName);
  return !parsed || !localStdioServerIds.has(parsed.serverId);
}

/** Filter once before serialization, and again at registration for legacy clients. */
export function selectAppTools(owner: AgentWorkerInitPayload | AppAgentRequestContext, payload: AppAgentPayload) {
  const access = appAgentAccess(payload);
  const allowed = agentToolsFor(access.local, access.network);
  const requested = new Set(payload.tools);
  const localServers = new Set(
    (owner.settings.mcp.servers ?? [])
      .filter(s => s.enabled && s.transport === 'stdio')
      .map(s => sanitizeMcpToolPart(s.id)),
  );
  return owner.toolDefinitions.filter(({ name }) => {
    if (name === 'task' || name === 'app_render' || (requested.size && !requested.has(name))) return false;
    if (!name.startsWith('mcp__')) return allowed.has(name);
    return access.network && appAgentAllowsMcpTool(name, access.local, localServers);
  });
}

/** A chat and multiple Apps can share one process. Only the request owner
 * supplies its model, enabled tools and explicitly inherited prompt sections. */
export function appRequestContext(owner: AgentWorkerInitPayload, payload: AppAgentPayload): AppAgentRequestContext {
  const { settings, workspacePath, runtime } = owner;
  const toolDefinitions = selectAppTools(owner, payload);
  const inherit = payload.inheritContext;
  return {
    settings, workspacePath, toolDefinitions,
    skillsSection: inherit?.skills ? buildSkillsSection(runtime.skillDefinitions ?? [], settings.lang) : '',
    runtime: {
      mode: runtime.mode,
      rulesSection: inherit?.projectRules ? runtime.rulesSection : undefined,
      customPrompt: inherit?.customPrompt ? runtime.customPrompt : undefined,
      skillDefinitions: toolDefinitions.some(t => t.name === 'skill_load')
        ? runtime.skillDefinitions?.map(({ name, enabled, id, displayName, sourcePath }) =>
          ({ name, enabled, id, displayName, sourcePath }))
        : undefined,
    },
  };
}
