import { WorkerCrashError } from '../agent/WorkerBackedAgent';
import type { Lang } from './i18n';

const RETRY_DELAYS = [200, 500, 1000];
const VISIBLE_WAIT = 30_000;

/** A page can be frozen while the worker is restarting. Stop must release
 * the send lock without waiting for the next visibility event or timeout. */
function wait(ms: number, signal: AbortSignal, page?: Document): Promise<void> {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(finish, ms);
    function cleanup() {
      clearTimeout(timer);
      page?.removeEventListener('visibilitychange', onVisible);
      signal.removeEventListener('abort', onAbort);
    }
    function finish() {
      cleanup();
      resolve();
    }
    function onVisible() {
      if (page?.visibilityState === 'visible') finish();
    }
    function onAbort() {
      cleanup();
      reject(signal.reason);
    }
    signal.addEventListener('abort', onAbort, { once: true });
    page?.addEventListener('visibilitychange', onVisible);
  });
}

interface RecoveryOptions<T> {
  signal: AbortSignal;
  lang: Lang;
  run: () => Promise<T>;
  startedTools: () => boolean;
  usesSidecar: () => boolean;
  prepareHistory: () => Promise<void>;
  rebuild: (useMainThread: boolean) => Promise<void>;
}

/** Retry only a worker crash before tool execution. A sidecar runs independently
 * of WebView visibility. The final main-thread attempt is never replayed. */
export async function recoverWorker<T>(options: RecoveryOptions<T>): Promise<T> {
  const { signal, lang } = options;
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await options.run();
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof WorkerCrashError) || attempt > RETRY_DELAYS.length) throw error;
      if (options.startedTools()) {
        const message = lang === 'en'
          ? 'A tool had already started. Check its result before continuing.'
          : lang === 'zh-TW'
            ? '已有工具開始執行，請確認執行結果後繼續。'
            : '已有工具开始执行，请确认执行结果后继续。';
        throw new WorkerCrashError(message, error.detail ?? error.message);
      }
    }

    if (attempt === 0) await options.prepareHistory();
    if (!options.usesSidecar() && typeof document !== 'undefined' && document.visibilityState !== 'visible') {
      await wait(VISIBLE_WAIT, signal, document);
    }
    const backoff = RETRY_DELAYS[attempt];
    if (backoff !== undefined) await wait(backoff, signal);
    signal.throwIfAborted();
    await options.rebuild(backoff === undefined);
  }
}
