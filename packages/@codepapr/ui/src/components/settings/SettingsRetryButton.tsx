import { useLayoutEffect, useRef, useState } from 'react';
import { useAgentStore } from '../../store/agentStore';
import { getTranslation, type Lang } from '../../utils/i18n';

/** A dismissed recovery prompt must not replace a draft typed while offline. */
export function SettingsRetryButton({ lang, startup = false }: { lang: Lang; startup?: boolean }) {
  const request = useRef<AbortController>();
  const [reading, setReading] = useState(false);
  useLayoutEffect(() => () => request.current?.abort(), []);

  const retry = async () => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setReading(true);
    const state = useAgentStore.getState();
    const restoreWorkspace = startup && !state.workspacePath && !state.sessions.length && !state._sessionInputState[''];
    try {
      await state.loadSettings({ restoreWorkspace, signal: controller.signal });
    } finally {
      request.current = undefined;
      if (!controller.signal.aborted) setReading(false);
    }
  };

  return (
    <button
      type="button"
      data-dialog-focus
      aria-disabled={reading}
      aria-busy={reading}
      onClick={() => void retry()}
      className="shrink-0 rounded-xl bg-accent px-4 py-2 text-sm font-medium text-on-accent aria-disabled:opacity-60"
    >
      {reading ? lang === 'en' ? 'Retrying…' : lang === 'zh-TW' ? '重試中…' : '重试中…' : getTranslation(lang).onboardingRetry}
    </button>
  );
}
