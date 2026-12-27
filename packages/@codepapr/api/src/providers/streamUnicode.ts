import type { IChatStreamEvent } from '@codepapr/types';
import { ProviderRequestError } from './ILLMProvider';

// In Unicode mode a valid pair is one code point outside the surrogate range.
const unpaired = /[\uD800-\uDFFF]/u;

function invalidText(provider: string): never {
  throw new ProviderRequestError({
    provider, retriable: false, message: 'Invalid UTF-16 in the response stream',
  });
}

/** An escaped pair can span JSON deltas, but each event must be valid on its
 *  own for the native JSON transport. Keep at most one code unit per channel. */
export function streamTextEvents(provider: string, onEvent: (event: IChatStreamEvent) => void) {
  const pending = { 'content-delta': '', 'reasoning-delta': '' };
  return {
    emit(event: IChatStreamEvent) {
      const type = event.type;
      if (type !== 'content-delta' && type !== 'reasoning-delta') return onEvent(event);
      const prefix = pending[type];
      if (!prefix && !unpaired.test(event.delta)) return onEvent(event);
      let delta = prefix + event.delta;
      pending[type] = /[\uD800-\uDBFF]$/.test(delta) ? delta.slice(-1) : '';
      if (pending[type]) delta = delta.slice(0, -1);
      if (unpaired.test(delta)) invalidText(provider);
      if (delta) onEvent({ ...event, delta });
    },
    finish() {
      if (pending['content-delta'] || pending['reasoning-delta']) invalidText(provider);
    },
  };
}

/** Validate decoded arguments only when the wire JSON could contain a lone
 *  surrogate. A literal backslash followed by uD800 is valid source code. */
export function validateToolText(
  provider: string,
  state: { id: string; name: string; argumentsText: string },
  args: Record<string, unknown>,
) {
  if (unpaired.test(state.name) || unpaired.test(state.id)) invalidText(provider);
  if (!state.argumentsText.includes('\\u') && !unpaired.test(state.argumentsText)) return;
  const stack: object[] = [args];
  while (stack.length) {
    for (const [key, value] of Object.entries(stack.pop()!)) {
      if (unpaired.test(key) || (typeof value === 'string' && unpaired.test(value))) invalidText(provider);
      if (value && typeof value === 'object') stack.push(value);
    }
  }
}
