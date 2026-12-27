import type { AgentWorkerToMainMessage } from './agentWorkerProtocol';

export function createLineReceiver(onLine: (line: string) => void) {
  let buffer = '';
  return (chunk: string) => {
    // A full session can span hundreds of reads. Scan only the new bytes.
    let start = 0;
    let newline = chunk.indexOf('\n');
    while (newline !== -1) {
      const line = (buffer + chunk.slice(start, newline)).trim();
      buffer = '';
      start = newline + 1;
      if (line) onLine(line);
      newline = chunk.indexOf('\n', start);
    }
    buffer += chunk.slice(start);
  };
}

// Keep the same threshold as WorkerBackedAgent's UI delta buffer.
const MAX_MERGED_CHARS = 4096;

export function createFrameWriter(write: (frame: AgentWorkerToMainMessage) => void) {
  let pending: { requestId: string; type: 'content-delta' | 'reasoning-delta'; delta: string } | undefined;
  let scheduled = false;
  const flush = () => {
    if (!pending) return;
    const { requestId, type, delta } = pending;
    pending = undefined;
    write({ type: 'stream', requestId, event: { type, delta } });
  };
  const drain = () => {
    scheduled = false;
    flush();
  };
  return (frame: AgentWorkerToMainMessage) => {
    // A single SSE read can yield many tiny fragments. Never cross a request,
    // channel, tool or lifecycle boundary, and never wait for the next read.
    if (frame.type === 'stream'
      && (frame.event.type === 'content-delta' || frame.event.type === 'reasoning-delta')
      && frame.event.delta.length < MAX_MERGED_CHARS) {
      const { type, delta } = frame.event;
      if (pending?.requestId === frame.requestId && pending.type === type
        && pending.delta.length + delta.length <= MAX_MERGED_CHARS) {
        pending.delta += delta;
        return;
      }
      flush();
      pending = { requestId: frame.requestId, type, delta };
      if (!scheduled) {
        scheduled = true;
        queueMicrotask(drain);
      }
      return;
    }
    flush();
    write(frame);
  };
}
