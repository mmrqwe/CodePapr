import { useLayoutEffect, useRef, useState } from 'react';

/** 一次只提交一个操作。IPC 已发出后，工作区或目标切换会让原面板失效。 */
export function useGitAction(onError: (message: string) => void) {
  const [activeGitActionKey, setActive] = useState<string | null>(null);
  const mounted = useRef(false);
  const busy = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function runGitAction<T>(
    key: string,
    request: () => Promise<T>,
    apply: (result: T) => void,
    settled?: () => void,
  ): Promise<void> {
    if (busy.current || !mounted.current) return;
    busy.current = true;
    setActive(key);
    try {
      const result = await request();
      if (mounted.current) apply(result);
    } catch (error) {
      if (mounted.current) onError(error instanceof Error ? error.message : String(error ?? ''));
    } finally {
      busy.current = false;
      if (mounted.current) {
        setActive(null);
        settled?.();
      }
    }
  }

  return { activeGitActionKey, runGitAction };
}

/** A preview can hash the entire worktree. Skip discarded mounts before
 *  starting IPC and ignore a response that outlives its dialog. */
export function requestGitPreview<T>(
  read: () => Promise<T>, ready: (plan: T) => void, failed: (message: string) => void,
) {
  let cancelled = false;
  void Promise.resolve().then(async () => {
    if (cancelled) return;
    const plan = await read();
    if (!cancelled) ready(plan);
  }).catch((error) => {
    if (!cancelled) failed(error instanceof Error ? error.message : String(error));
  });
  return () => { cancelled = true; };
}
