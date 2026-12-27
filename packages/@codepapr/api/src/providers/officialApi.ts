import type { IChatRequest } from '@codepapr/types';

export function isOfficialApiHost(baseURL: string | undefined, hostname: string): boolean {
  try {
    const url = new URL(baseURL ?? '');
    return url.protocol === 'https:' && url.hostname === hostname;
  } catch {
    return false;
  }
}

function openAIModelName(model: string): string {
  const name = model.trim().toLowerCase();
  return name.startsWith('ft:') ? name.split(':')[1] : name;
}

function isOpenAIReasoningModel(model: string): boolean {
  return /^(?:o[1-9]\d*|gpt-(?:[5-9]|\d{2,}))(?=[.-]|$)/.test(openAIModelName(model));
}

type OpenAIEndpoint = 'chat' | 'response';

function fixedEfforts(model: string, api: OpenAIEndpoint, effort?: string) {
  const name = openAIModelName(model);
  const luna = /^gpt-6-luna(?:-\d{4}-\d{2}-\d{2})?$/.test(name);
  if (!luna && !/^gpt-6\.3-astra(?:-\d{4}-\d{2}-\d{2})?$/.test(name)) return;
  const options = ['low', 'medium', 'high', 'xhigh'];
  if (luna) options.unshift('none');
  if (luna || api === 'response') options.push('max');
  const value = effort?.trim();
  return {
    luna,
    options,
    effort: value && options.includes(value) ? value
      : value === 'minimal' || value === 'none' ? 'low'
      : value === 'max' ? 'xhigh' : undefined,
  };
}

/** The profile editor and the wire format share the same fixed-effort list. */
export function officialOpenAIThinkingOptions(
  baseURL: string, model: string, api: OpenAIEndpoint, effort?: string,
) {
  return isOfficialApiHost(baseURL, 'api.openai.com') ? fixedEfforts(model, api, effort) : undefined;
}

type ReasoningRequest = Pick<IChatRequest, 'model' | 'thinking' | 'tools'>;

export function officialOpenAIReasoningEffort(
  request: ReasoningRequest, api: OpenAIEndpoint = 'chat',
): string | undefined {
  const fixed = fixedEfforts(request.model, api, request.thinking?.reasoningEffort);
  if (fixed?.luna) {
    // Luna Chat Completions only accepts function tools with reasoning disabled.
    if (request.thinking?.type === 'disabled' ||
        (api === 'chat' && request.tools?.some(tool => typeof tool?.name === 'string' && tool.name.trim()))) {
      return 'none';
    }
  }
  if (request.thinking?.type !== 'enabled' || !isOpenAIReasoningModel(request.model)) {
    return undefined;
  }
  const fallback = api === 'response' ? 'medium' : undefined;
  if (fixed) return fixed.effort ?? fallback;
  const name = openAIModelName(request.model);
  if (/^o1-(?:mini|preview)(?:-|$)/.test(name)) {
    return undefined;
  }
  const effort = request.thinking.reasoningEffort?.trim();
  if (!effort || !/^(?:none|minimal|low|medium|high|xhigh|max)$/.test(effort)) {
    return fallback;
  }
  if (/^o[1-9]\d*(?:-|$)/.test(name) && !/^(?:low|medium|high)$/.test(effort)) {
    return fallback;
  }
  if (effort === 'none' && /^gpt-6(?:-astra|\.1-sol|\.2-(?:astra|sol))(?=-|$)/.test(name)) {
    return fallback;
  }
  if (effort === 'minimal' && /^gpt-6\.1-sol(?:-|$)/.test(name)) {
    return fallback;
  }
  if (effort === 'minimal' && /^gpt-5\.4(?:-\d{4}-\d{2}-\d{2})?$/.test(name)) {
    return 'low';
  }
  return effort;
}

export function supportsOfficialOpenAISampling(
  model: string, effort: string | undefined, api: OpenAIEndpoint = 'chat',
): boolean {
  if (!isOpenAIReasoningModel(model)) {
    return true;
  }
  const name = openAIModelName(model);
  if (api === 'response' && effort === 'none' && /^gpt-6-luna(?:-\d{4}-\d{2}-\d{2})?$/.test(name)) return true;
  // GPT-5.1/5.2 default to no reasoning. GPT-5.4 supports sampling at effort "none".
  return (effort === undefined && /^gpt-5\.[12](?:-\d{4}-\d{2}-\d{2})?$/.test(name)) ||
    (effort === 'none' && /^gpt-5\.[124](?:-(?:mini|nano))?(?:-\d{4}-\d{2}-\d{2})?$/.test(name));
}

/** Responses relays accept arbitrary effort strings, with one explicit Luna
 * compatibility rule. Keep the editor and the serialized payload in sync. */
export function responseReasoning(request: ReasoningRequest, official: boolean) {
  if (official) {
    const effort = officialOpenAIReasoningEffort(request, 'response');
    return { effort, allowsSampling: supportsOfficialOpenAISampling(request.model, effort, 'response') };
  }
  if (!/^gpt-6-luna(?:-\d{4}-\d{2}-\d{2})?$/i.test(request.model.trim())) {
    return { effort: undefined, allowsSampling: true };
  }
  const value = request.thinking?.reasoningEffort?.trim() || 'medium';
  const effort = !request.thinking ? undefined : request.thinking.type === 'disabled' ? 'none'
    : value === 'minimal' ? 'low' : value;
  return { effort, allowsSampling: effort === 'none' };
}

export function allowsOpenAIProfileSampling(
  baseURL: string, model: string, api: OpenAIEndpoint, thinking: IChatRequest['thinking'],
): boolean {
  const official = isOfficialApiHost(baseURL, 'api.openai.com');
  const request = { model, thinking };
  if (api === 'response') return responseReasoning(request, official).allowsSampling;
  return !official || supportsOfficialOpenAISampling(model, officialOpenAIReasoningEffort(request));
}
