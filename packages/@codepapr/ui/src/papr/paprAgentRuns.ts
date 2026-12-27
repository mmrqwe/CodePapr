import type { PaprAgentDef, PaprManifest } from '@codepapr/types';
import { getActiveWorkspaceRevision, isFinishingAppAgent, useAgentStore } from '../store/agentStore';
import { getCharacterById, useCharactersStore } from '../store/charactersStore';
import { createAppProjectMemoryReader } from '../store/internals/sessionProjectMemory';
import { isPermissionWaitActive, subscribePermissionWait } from '../store/permissionStore';
import { pushDebugLog } from '../store/debugLogStore';
import { createAppAgentIdleWindow } from '../agent/agentWorkerProtocol';
import { WorkerCrashError } from '../agent/WorkerBackedAgent';
import { createId } from '../utils/createId';
import { platformSandboxWarning } from '../utils/platformSandbox';
import { acquireSleepPrevention, releaseSleepPrevention } from '../utils/sleepPrevention';
import { resolveCharacterInteractionMode } from '../utils/characterTypes';
import { resolveEffectiveAccess } from './levelGrants';
import { usePermissionStore } from './permissionStore';
import { normalizeWorkspaceId } from './projectRecordScope';

function appProjectMemoryAllowed(): boolean {
  const { settings, sessions, activeSessionId } = useAgentStore.getState();
  if (settings.agentToolProfile === 'minimal') return false;
  if (!settings.experimentalCharacters || !activeSessionId) return true;
  const characterId = sessions.find((session) => session.id === activeSessionId)?.activeCharacterId;
  if (!characterId) return true;
  const character = useCharactersStore.getState().loaded ? getCharacterById(characterId) : null;
  return character !== null && resolveCharacterInteractionMode(character) !== 'roleplay';
}

function describeFailure(err: unknown) {
  const errMsg = String(err);
  const name = err instanceof Error ? err.name : '';
  let code = 'AGENT_ERROR';
  if (name === 'AbortError') {
    code = 'CANCELLED';
  } else if (name === 'ModelError') {
    code = 'MODEL_ERROR';
  } else if (name === 'TimeoutError' || errMsg.includes('timeout') || errMsg.includes('timed out') || errMsg.includes('TIMEOUT')) {
    code = 'TIMEOUT';
  } else if (errMsg.includes('model') && (errMsg.includes('not found') || errMsg.includes('invalid') || errMsg.includes('配置'))) {
    code = 'MODEL_ERROR';
  } else if (errMsg.includes('API key') || errMsg.includes('api key') || errMsg.includes('authentication') || errMsg.includes('401') || errMsg.includes('403')) {
    code = 'AUTH_ERROR';
  } else if (errMsg.includes('network') || errMsg.includes('fetch') || errMsg.includes('ECONNREFUSED') || errMsg.includes('ENOTFOUND')) {
    code = 'NETWORK_ERROR';
  } else if (errMsg.includes('permission denied') || errMsg.includes('权限') || errMsg.includes('PERMISSION')) {
    code = 'PERMISSION_DENIED';
  }
  return { code, message: errMsg };
}

interface RunRequest {
  appId: string;
  reqId: string;
  task: string;
  model?: string;
  definition: PaprAgentDef;
  manifest: () => PaprManifest | undefined;
  loadingPermissions: Promise<void> | null;
  isCurrent: () => boolean;
  post: (message: object) => void;
  respond: (result?: unknown, error?: { code: string; message: string }) => void;
}

/** One bridge owns the cancellation handles for its document. The Worker may serve many bridges. */
export class PaprAgentRuns {
  private readonly runs = new Map<string, () => void>();

  cancel(reqId: string): boolean {
    const cancel = this.runs.get(reqId);
    if (!cancel) return false;
    cancel();
    return true;
  }

  cancelAll(): void {
    for (const cancel of this.runs.values()) cancel();
  }

  start(request: RunRequest): void {
    const { appId, reqId, task, model, definition, respond, post, isCurrent } = request;
    if (this.runs.has(reqId)) return;
    const workerId = createId();
    const agentName = definition.name;
    const requestedWorkspace = useAgentStore.getState().workspacePath;
    const requestedRevision = getActiveWorkspaceRevision();
    const requestedMemory = definition.inheritContext?.projectMemory === true && appProjectMemoryAllowed();
    let cancelWorker: (() => void) | undefined;
    let unsubscribe: (() => void) | undefined;
    let unsubscribeWorkspace: (() => void) | undefined;
    let held = false;
    let done = false;
    const active = () => !done && isCurrent();
    const finish = () => {
      if (done) return;
      done = true;
      this.runs.delete(reqId);
      unsubscribe?.();
      unsubscribeWorkspace?.();
      if (held) void releaseSleepPrevention();
    };

    const stop = () => {
      finish();
      try {
        cancelWorker?.();
      } catch (error) {
        pushDebugLog('papr', `Failed to cancel App Agent: ${String(error)}`);
      }
    };
    this.runs.set(reqId, () => {
      stop();
      respond(undefined, { code: 'CANCELLED', message: 'App Agent was cancelled.' });
    });

    const currentDefinition = () => request.manifest()?.agents?.find(item => item.name === agentName);
    const deny = () => respond(undefined, { code: 'PERMISSION_DENIED', message: 'Application permissions or agent declaration unavailable.' });
    const changedWorkspace = () => respond(undefined, { code: 'NO_AGENT', message: 'The workspace changed during this App Agent request.' });

    async function run() {
      // Loading an override must never temporarily grant the full manifest allowance.
      if (!usePermissionStore.getState().appSettings) {
        await request.loadingPermissions;
        if (!active()) return;
        if (!usePermissionStore.getState().appSettings) return deny();
      }

      let agent;
      try {
        agent = await useAgentStore.getState().ensureAgentForApp();
      } catch (error) {
        if (active()) respond(undefined, { code: 'NO_AGENT', message: error instanceof Error ? error.message : String(error) });
        return;
      }
      if (!active()) return;
      const { workspacePath, _appAgent } = useAgentStore.getState();
      const revision = getActiveWorkspaceRevision();
      if (_appAgent !== agent || (requestedWorkspace && (
        requestedWorkspace !== workspacePath || requestedRevision !== revision
      ))) return changedWorkspace();
      const ownsWorkspace = (dispatched = false) => {
        const current = useAgentStore.getState();
        return current.workspacePath === workspacePath && getActiveWorkspaceRevision() === revision
          && (current._appAgent === agent || (dispatched && isFinishingAppAgent(agent)));
      };

      let projectMemorySection: string | null = null;
      const allowsMemory = () => currentDefinition()?.inheritContext?.projectMemory === true && appProjectMemoryAllowed();
      if (requestedMemory && allowsMemory()) {
        const memory = await createAppProjectMemoryReader(workspacePath, appId)();
        if (!active()) return;
        if (!ownsWorkspace()) return changedWorkspace();
        if (allowsMemory()) projectMemorySection = memory ?? null;
      }

      const confirmed = usePermissionStore.getState().appSettings;
      const manifest = request.manifest();
      const agentDef = currentDefinition();
      if (!confirmed || !manifest || !agentDef) return deny();
      const access = resolveEffectiveAccess(manifest, confirmed, appId, normalizeWorkspaceId(workspacePath));
      const warning = platformSandboxWarning(access);
      if (warning) pushDebugLog('papr', `[${appId}] ${warning}`);

      // The SDK and Worker must agree on long tools and on pauses for a user's decision.
      // No top-level reqId: older SDKs ignore this frame instead of resolving the run.
      const idleWindow = createAppAgentIdleWindow(useAgentStore.getState().settings.toolIpcTimeoutMs);
      const updateIdle = (waiting: boolean) => {
        if (active()) post({ __papr: true, type: 'papr://agent.idle', payload: { reqId, idleTimeoutMs: idleWindow(), waiting } });
      };
      unsubscribe = subscribePermissionWait(updateIdle);
      updateIdle(isPermissionWaitActive());
      held = true;
      void acquireSleepPrevention();
      cancelWorker = () => agent.cancelAppAgent?.(workerId);
      // A worker retired by a settings change is no longer the store's current
      // handle. Its outstanding requests still belong to the original project.
      unsubscribeWorkspace = useAgentStore.subscribe(state => {
        if (!done && (state.workspacePath !== workspacePath || getActiveWorkspaceRevision() !== revision)) {
          stop();
          if (isCurrent()) changedWorkspace();
        }
      });
      try {
        const result = await agent.runAppAgent({
          appId, agentName, task, workspacePath,
          systemPrompt: agentDef.systemPrompt,
          model: model || agentDef.model,
          tools: agentDef.tools,
          maxToolRounds: agentDef.maxToolRounds,
          local: access.local,
          network: access.network,
          inheritContext: agentDef.inheritContext,
          projectMemorySection,
        }, event => {
          if (!active() || !ownsWorkspace(true)) return;
          const previous = idleWindow();
          if (idleWindow(event) !== previous) updateIdle(isPermissionWaitActive());
          post({ __papr: true, reqId, type: 'stream', event });
        }, workerId);
        if (!active()) return;
        if (!ownsWorkspace(true)) return changedWorkspace();
        respond(result);
      } catch (error) {
        if (!active()) return;
        if (!ownsWorkspace(true)) return changedWorkspace();
        if (error instanceof WorkerCrashError || (error instanceof Error && error.name === 'WorkerCrashError')) {
          try { agent.destroy(); } catch { /* already retired */ }
          if (useAgentStore.getState()._appAgent === agent) useAgentStore.setState({ _appAgent: null });
        }
        respond(undefined, describeFailure(error));
      }
    }

    void run().catch(error => {
      if (active()) respond(undefined, describeFailure(error));
    }).finally(finish);
  }
}
