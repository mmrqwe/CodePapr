import { rejectBrokenToolBatch, type StreamingToolCallState } from './streaming';

export interface ResponsesToolCallState extends StreamingToolCallState {
  itemId?: string;
  callId?: string;
  outputIndex?: number;
  added?: boolean;
  completed?: boolean;
  inSnapshot?: boolean;
}

interface ToolPatch {
  phase: 'added' | 'delta' | 'done' | 'snapshot';
  callId?: string;
  itemId?: string;
  outputIndex?: number;
  name?: string;
  argumentsText?: string;
}

/** A Responses item has an output position (including non-tool items), an item
 * ID and a call ID. Gateways can send just one of these on each fragment. */
export function upsertResponsesToolCall(states: ResponsesToolCallState[], patch: ToolPatch) {
  const call = patch.callId?.trim();
  const item = patch.itemId?.trim();
  const index = patch.outputIndex;
  const snapshot = patch.phase === 'snapshot';
  const available = (s: ResponsesToolCallState) => s && !(snapshot && s.inSnapshot);
  const byIndex = index == null ? undefined : states.find(s => available(s) && s.outputIndex === index);
  const byItem = !item ? undefined : states.find(s => available(s) && (s.itemId === item || s.id === item));
  if (byIndex && byItem && byIndex !== byItem) rejectBrokenToolBatch('response');
  let state = byIndex ?? byItem;
  if (!state && call) {
    const previous = states.find(s => available(s) && (s.id === call || s.itemId === call));
    // Keep distinct declarations with the same call ID. Agent compares
    // complete arguments and rejects conflicts before dispatching any tool.
    const separate = previous && patch.phase !== 'delta' && (
      (item && previous.itemId && previous.itemId !== item) ||
      (index != null && previous.outputIndex != null && previous.outputIndex !== index) ||
      (patch.phase === 'added' && previous.added)
    );
    if (!separate) state = previous;
  }
  if (!call && !item && index == null && (patch.phase === 'delta' || patch.phase === 'done')) {
    // Legacy single-call endpoints omit all IDs. Never default to the last
    // tool in a parallel batch when more than one could own the fragment.
    const active = states.filter(s => s && !s.completed);
    if (active.length > 1) rejectBrokenToolBatch('response');
    state = active[0] ?? (states.length === 1 ? states[0] : undefined);
  }

  if (!state) {
    state = { id: call || item || `call-${states.length}`, name: '', argumentsText: '' };
    states.push(state);
  }
  const name = patch.name?.trim();
  if ((index != null && state.outputIndex != null && state.outputIndex !== index) ||
      (call && state.callId && state.callId !== call && state.itemId !== call) ||
      (item && state.itemId && state.itemId !== item && state.callId !== item) ||
      (name && state.name && name !== state.name)) rejectBrokenToolBatch('response');

  state.callId ||= call;
  state.itemId ||= item;
  state.outputIndex ??= index;
  state.id = state.callId || state.itemId || state.id;
  state.name ||= name || '';
  if (patch.phase === 'added') state.added = true;
  if (patch.phase === 'done') state.completed = true;
  if (snapshot) state.inSnapshot = true;
  if (patch.argumentsText) {
    if (patch.phase === 'delta') state.argumentsText += patch.argumentsText;
    else state.argumentsText = patch.argumentsText;
  }
}

export function orderedResponsesCalls(states: ResponsesToolCallState[]) {
  if (states.length > 1 && states.every(s => s.outputIndex != null)) {
    states.sort((a, b) => a.outputIndex! - b.outputIndex!);
  }
  return states;
}
