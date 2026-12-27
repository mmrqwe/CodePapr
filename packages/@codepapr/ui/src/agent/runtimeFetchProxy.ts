import type { AgentRuntimeHost } from './agentRuntimeHost';
import type { AgentWorkerToMainMessage, MainToAgentWorkerMessage } from './agentWorkerProtocol';

type FetchReply = Extract<MainToAgentWorkerMessage, { type: `fetch-response-${string}` }>;
type FetchCancel = Extract<AgentWorkerToMainMessage, { type: 'fetch-cancel' }>;

interface PendingFetch {
  resolve: (response: Response) => void;
  reject: (error: Error) => void;
  controller: ReadableStreamDefaultController<Uint8Array>;
  body: ReadableStream<Uint8Array>;
  signal?: AbortSignal;
  cancel: () => void;
  started: boolean;
}

async function encodeBody(body: BodyInit, signal?: AbortSignal): Promise<Uint8Array> {
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  if (!(body instanceof ReadableStream)) return new TextEncoder().encode(String(body));

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  // No IPC request exists yet. Cancel the local read without waiting for a
  // potentially slow source to finish its own clean-up.
  const cancel = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }

  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

/** Worker fetch fallback. Resolve headers once, then keep ownership until the body ends. */
export class RuntimeFetchProxy {
  private readonly pending = new Map<string, PendingFetch>();
  private nextId = 0;

  constructor(
    private readonly post: AgentRuntimeHost['postMessage'],
    private readonly notifyCancellation: (message: FetchCancel) => void,
  ) {}

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : undefined;
    const signal = init?.signal === undefined ? request?.signal : init.signal ?? undefined;
    signal?.throwIfAborted();
    const url = request?.url ?? String(input);
    const method = init?.method ?? request?.method ?? 'GET';
    const headers = new Headers(request?.headers ?? init?.headers);
    if (request && init?.headers) {
      for (const [key, value] of new Headers(init.headers)) headers.set(key, value);
    }
    const source = init?.body === undefined ? request?.body : init.body;
    const data = source == null ? null : await encodeBody(source, signal);
    signal?.throwIfAborted();

    const fetchId = `fetch-${++this.nextId}`;
    const cancel = () => {
      if (!this.pending.has(fetchId)) return;
      this.finish(fetchId, new DOMException('The user aborted a request.', 'AbortError'));
      this.notifyCancellation({ type: 'fetch-cancel', fetchId });
    };
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; }, cancel });
    return new Promise<Response>((resolve, reject) => {
      this.pending.set(fetchId, { resolve, reject, controller, body, signal, cancel, started: false });
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        this.post({ type: 'fetch-request', fetchId, url, method, headers: Array.from(headers), body: data });
      } catch (error) {
        this.finish(fetchId, error instanceof Error ? error : new Error(String(error)));
      }
    });
  };

  accept(frame: FetchReply): void {
    const pending = this.pending.get(frame.fetchId);
    if (!pending) return;
    switch (frame.type) {
      case 'fetch-response-start':
        if (pending.started) return;
        try {
          const noBody = [101, 103, 204, 205, 304].includes(frame.status);
          const response = new Response(noBody ? null : pending.body, {
            status: frame.status, statusText: frame.statusText, headers: new Headers(frame.headers),
          });
          pending.started = true;
          pending.resolve(response);
        } catch (error) {
          // A malformed response only fails this request.
          this.finish(frame.fetchId, error instanceof Error ? error : new Error(String(error)));
        }
        return;
      case 'fetch-response-chunk':
        try {
          pending.controller.enqueue(frame.chunk);
        } catch {
          // The body reader may already have closed.
        }
        return;
      case 'fetch-response-end':
        this.finish(frame.fetchId);
        return;
      case 'fetch-response-error':
        this.finish(frame.fetchId, new Error(frame.error));
    }
  }

  private finish(fetchId: string, error?: Error): void {
    const pending = this.pending.get(fetchId);
    if (!pending) return;
    this.pending.delete(fetchId);
    pending.signal?.removeEventListener('abort', pending.cancel);
    try {
      if (error) pending.controller.error(error);
      else pending.controller.close();
    } catch {
      // A reader cancellation closes the stream before invoking cancel().
    }
    if (pending.started) return;
    if (error) pending.reject(error);
    // Legacy hosts can send an end without headers.
    else pending.resolve(new Response(null, { status: 200, statusText: 'OK' }));
  }
}
