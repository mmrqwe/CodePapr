import { ProviderRequestError } from './ILLMProvider';

// A later success marker must never revive a rejected or truncated batch.
// Compatible gateways can omit the reason entirely or use custom success values.
const failures = new Set([
  'error', 'failed', 'cancelled', 'canceled', 'aborted', 'interrupted', 'incomplete',
  'insufficient_system_resource', 'server_error', 'timeout',
]);
const refusals = new Set(['refusal', 'refused', 'content_filter', 'blocked', 'safety']);

export function mergeFinishReason(previous: string | undefined, next?: string | null): string | undefined {
  if (!next) return previous;
  const reason = next.trim().toLowerCase();
  if (failures.has(reason)) return reason;
  if (previous && (failures.has(previous) || refusals.has(previous))) return previous;
  if (refusals.has(reason)) return reason;
  return previous === 'length' ? previous : reason;
}

export function checkCompletion(provider: string, reason: string | undefined, text: string, hasTools: boolean) {
  if (!reason) return;
  const status = reason.trim().toLowerCase();
  // A text-only refusal is a valid, visible answer. An empty refusal is final
  // too, so fail explicitly instead of retrying it as a blank response.
  if (failures.has(status) || (refusals.has(status) && (hasTools || !text.trim()))) {
    throw new ProviderRequestError({
      provider,
      message: `Provider stopped the response (${status}).${hasTools ? ' No tools were executed.' : ''}`,
    });
  }
}

export interface ChatText {
  content?: string | Array<{ type?: string; text?: string; refusal?: string }> | null;
  refusal?: string | null;
}

export function readChatText(message: ChatText) {
  let text = typeof message.content === 'string' ? message.content : '';
  let refused = !!message.refusal;
  if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part.type === 'refusal') {
        refused = true;
        text += part.refusal ?? part.text ?? '';
      } else if (!part.type || part.type === 'text' || part.type === 'output_text') {
        text += part.text ?? '';
      }
    }
  }
  if (message.refusal && !text.includes(message.refusal)) text += message.refusal;
  return { text, refused };
}
