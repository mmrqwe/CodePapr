import {
  ClaudeProvider,
  DEFAULT_LOCAL_BASE_URL,
  DeepSeekProvider,
  LocalProvider,
  OpenAIProvider,
  ResponseProvider,
} from '@codepapr/api';
import { resolveProviderName } from './settingsNormalizer';
import { IS_LITE } from '../../buildFlavor';
import { resolveFastProviderRoute } from './workerSettings';
import type { ApiFormat, ApiMode, ModelProfile } from './types';
import type { RequestBodyOverrides } from '@codepapr/types';
import type { ProviderConfig } from '@codepapr/api';

interface ProviderBuildInput {
  apiMode: ApiMode;
  apiFormat: ApiFormat;
  apiKey: string;
  baseURL: string;
  streamIdleTimeoutMs?: number;
  /** Runtime-only transport for the owning turn. Omit to use the global fetch. */
  fetchFn?: ProviderConfig['fetchFn'];
  /** Total HTTP attempts for callers with an explicit request budget. */
  maxRetries?: number;
  extraHeaders?: Record<string, string>;
  requestBodyOverrides?: RequestBodyOverrides;
}

export function buildProviderInstance(
  s: ProviderBuildInput,
  sessionId?: string
) {
  const idleTimeoutMs = s.streamIdleTimeoutMs ?? 30000;
  if (s.apiMode === 'local') {
    return new LocalProvider({
      apiKey: s.apiKey.trim() || 'local',
      baseURL: s.baseURL.trim().replace(/\/+$/, '') || DEFAULT_LOCAL_BASE_URL,
      idleTimeoutMs,
      ...(s.fetchFn ? { fetchFn: s.fetchFn } : {}),
      ...(s.maxRetries !== undefined ? { maxRetries: s.maxRetries } : {}),
      ...(s.extraHeaders ? { extraHeaders: s.extraHeaders } : {}),
      requestBodyOverrides: s.requestBodyOverrides,
    });
  }

  const cfg: ProviderConfig = {
    apiKey: s.apiKey.trim(),
    idleTimeoutMs,
    ...(s.fetchFn ? { fetchFn: s.fetchFn } : {}),
    ...(s.maxRetries !== undefined ? { maxRetries: s.maxRetries } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(s.extraHeaders ? { extraHeaders: s.extraHeaders } : {}),
    requestBodyOverrides: s.requestBodyOverrides,
  };
  if (s.apiMode === 'custom') {
    cfg.baseURL = s.baseURL.trim().replace(/\/+$/, '');
  }

  switch (resolveProviderName(s)) {
    case 'deepseek': return new DeepSeekProvider(cfg);
    case 'openai': return new OpenAIProvider(cfg);
    case 'response': return new ResponseProvider(cfg);
    case 'claude': return new ClaudeProvider(cfg);
  }
}

export function buildProviderForProfile(
  profile: ModelProfile,
  streamIdleTimeoutMs: number = 30000,
  sessionId?: string
) {
  return buildProviderInstance(
    {
      apiMode: profile.apiMode,
      apiFormat: profile.apiFormat,
      apiKey: profile.apiKey,
      baseURL: profile.baseURL,
      streamIdleTimeoutMs,
      extraHeaders: profile.extraHeaders,
      requestBodyOverrides: profile.requestBodyOverrides,
    },
    sessionId
  );
}

interface FastProviderBuildInput extends ProviderBuildInput {
  /** 快速档凭据（来自 active fast profile）。缺省（旧档/无配置）时回退主档。 */
  fastApiMode?: ApiMode;
  fastApiFormat?: ApiFormat;
  fastApiKey?: string;
  fastBaseURL?: string;
  fastRequestBodyOverrides?: RequestBodyOverrides;
}

/** 快速档只在请求目标一致时继承主档凭据。 */
export function buildFastProviderInstance(
  s: FastProviderBuildInput,
  sessionId?: string
) {
  return buildProviderInstance(
    {
      ...resolveFastProviderRoute(s),
      streamIdleTimeoutMs: s.streamIdleTimeoutMs,
      maxRetries: s.maxRetries,
      requestBodyOverrides: s.fastRequestBodyOverrides,
    },
    sessionId
  );
}

export { toWorkerAgentSettings, resolveWorkerMultimodalEnabled } from './workerSettings';

export function shouldUseWorkerAgentRuntime(): boolean {
  if (typeof Worker === 'undefined') {
    return false;
  }
  // Lite has no Node sidecar, even if a previous install selected it.
  if (IS_LITE) return true;

  if (import.meta.env?.MODE === 'test') {
    return false;
  }

  if (typeof navigator !== 'undefined' && /jsdom|happy-dom/i.test(navigator.userAgent)) {
    return false;
  }

  const override = agentRuntimeOverride();
  if (override === 'worker') {
    return true;
  }
  if (override === 'main' || override === 'sidecar') {
    return false;
  }
  // Tauri default is the Node sidecar. Worker is emergency rollback only.
  // Non-Tauri browser (vite preview) still uses a Worker.
  return !isTauriRuntime();
}

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function agentRuntimeOverride(): string | null {
  try {
    const fromStorage = localStorage.getItem('codepapr-agent-runtime');
    if (fromStorage && fromStorage.trim()) {
      return fromStorage.trim().toLowerCase();
    }
  } catch {
    // private mode / non-browser
  }
  const fromEnv = import.meta.env?.VITE_AGENT_RUNTIME;
  if (typeof fromEnv === 'string' && fromEnv.trim()) {
    return fromEnv.trim().toLowerCase();
  }
  return null;
}

/** Desktop P2: Node sidecar unless explicitly rolled back to `worker` or `main`. */
export function shouldUseSidecarAgentRuntime(): boolean {
  if (IS_LITE || import.meta.env?.MODE === 'test') {
    return false;
  }
  if (typeof navigator !== 'undefined' && /jsdom|happy-dom/i.test(navigator.userAgent)) {
    return false;
  }
  const override = agentRuntimeOverride();
  if (override === 'worker' || override === 'main') {
    return false;
  }
  if (override === 'sidecar') {
    return true;
  }
  return isTauriRuntime();
}
