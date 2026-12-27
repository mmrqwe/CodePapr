import type { BatchReply, BatchRequest } from './messageBatch.worker';

let worker: Worker | undefined;
let sequence = 0;
let idle: ReturnType<typeof setTimeout> | undefined;
const jobs = new Map<number, (reply?: BatchReply) => void>();

function stop(target: Worker) {
  if (worker !== target) return;
  worker = undefined;
  target.terminate();
  for (const finish of jobs.values()) finish();
  jobs.clear();
  clearTimeout(idle);
}

function start(): Worker {
  const current = new Worker(new URL('./messageBatch.worker.ts', import.meta.url), { type: 'module' });
  current.onmessage = ({ data }: MessageEvent<BatchReply>) => jobs.get(data?.id)?.(data);
  current.onerror = (error) => {
    error.preventDefault();
    stop(current);
  };
  current.onmessageerror = () => stop(current);
  return current;
}

/** Share a worker across a burst of saves. Failure or a stalled worker
 * returns the job to the local encoder, never an assumed "no change". */
export function encodeOffThread(json: string, save: boolean): Promise<BatchReply | undefined> {
  return new Promise((resolve) => {
    clearTimeout(idle);
    try {
      const current = worker ??= start();
      const id = ++sequence;
      const timeout = setTimeout(() => stop(current), 3000);
      jobs.set(id, (reply) => {
        clearTimeout(timeout);
        jobs.delete(id);
        if (!jobs.size && worker === current) idle = setTimeout(() => stop(current), 8000);
        const valid = reply && /^[a-f0-9]{64}$/.test(reply.hash) && (!save || typeof reply.canonical === 'string');
        resolve(valid ? reply : undefined);
      });
      current.postMessage({ id, json, save } satisfies BatchRequest);
    } catch {
      if (worker) stop(worker);
      resolve(undefined);
    }
  });
}
