import { useLayoutEffect, useRef, useState } from 'react';
import { errorMessage } from '@codepapr/common';
import { connectionErrorText, type ConnectionProfile } from './connectionPrivacy';

type Check<T> =
  | { status: 'connecting' }
  | { status: 'success'; value: T }
  | { status: 'error'; message: string };

/** A result belongs to exactly one draft. IPC may complete after cancellation. */
export function useConnectionCheck<T>(
  target: ConnectionProfile | string | undefined,
  test: (signal: AbortSignal) => Promise<T>,
  timeoutMessage: string,
) {
  const [check, setCheck] = useState<Check<T>>();
  const active = useRef<AbortController>();

  useLayoutEffect(() => {
    setCheck(undefined);
    return () => {
      active.current?.abort();
      active.current = undefined;
    };
  }, [target]);

  const run = async () => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setCheck({ status: 'connecting' });
    const timer = setTimeout(() => {
      if (active.current !== controller) return;
      active.current = undefined;
      controller.abort();
      setCheck({ status: 'error', message: timeoutMessage });
    }, 30_000);
    controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    try {
      const value = await test(controller.signal);
      if (active.current === controller) setCheck({ status: 'success', value });
    } catch (error) {
      if (active.current === controller) {
        setCheck({ status: 'error', message: connectionErrorText(errorMessage(error), target).slice(0, 500) });
      }
    } finally {
      clearTimeout(timer);
      if (active.current === controller) active.current = undefined;
    }
  };

  return { check, run, pending: check?.status === 'connecting' };
}
