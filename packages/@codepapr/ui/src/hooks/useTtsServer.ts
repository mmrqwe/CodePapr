import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { useAgentStore } from '../store/agentStore';
import { getTranslation } from '../utils/i18n';

export type TtsServerStatus = 'unknown' | 'starting' | 'running' | 'stopped' | 'error';
export interface TtsInstallStatus {
  installed: boolean;
  api_py: boolean;
  venv_ok: boolean;
  models_ok: boolean;
}
export interface TtsServerLogLine {
  stream: 'stdout' | 'stderr' | 'system';
  line: string;
  ts: number;
}

interface Started {
  device?: string;
  model_version?: string;
  half_precision?: boolean;
}

const POLL_MS = 2_000;
const START_LIMIT_MS = 120_000; // native readiness check allows 90 seconds

/** Native events supersede pending probes. Poll only while waiting for a
 *  start, and never start a second probe while the first is outstanding. */
export function useTtsServer(enabled: boolean, onPlaybackEnded: () => void) {
  const [serverStatus, setStatus] = useState<TtsServerStatus>('unknown');
  const status = useRef<TtsServerStatus>('unknown');
  const [details, setDetails] = useState<Started>({});
  const [lastError, setLastError] = useState<string | null>(null);
  const [installed, setInstalled] = useState<boolean | null>(null);
  const [serverLog, setServerLog] = useState<TtsServerLogLine[]>([]);
  const generation = useRef(0);
  const installRequest = useRef<symbol | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const deadline = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const invalidate = useCallback(() => {
    generation.current++;
    clearTimeout(timer.current);
    clearTimeout(deadline.current);
  }, []);

  const transition = useCallback((next: TtsServerStatus, info?: Started, error?: string) => {
    invalidate();
    status.current = next;
    setStatus(next);
    setDetails(info ?? {});
    setLastError(error ?? null);
  }, [invalidate]);

  const refreshInstalled = useCallback(async () => {
    if (!enabled) return null;
    const request = Symbol();
    installRequest.current = request;
    const result = await invoke<TtsInstallStatus>('tts_check_installed').catch(() => null);
    if (request !== installRequest.current) return null;
    setInstalled(result?.installed ?? null);
    return result;
  }, [enabled]);

  const startServer = useCallback((modelVersion = 'v4', fineTunedModelPath = '') => {
    if (!enabled || status.current === 'starting' || status.current === 'running') return;
    setServerLog([]);
    transition('starting');
    const current = generation.current;
    const poll = async () => {
      if (current !== generation.current) return;
      const ready = await invoke<boolean>('tts_server_status').catch(() => false);
      if (current !== generation.current) return;
      if (ready) transition('running');
      else timer.current = setTimeout(poll, POLL_MS);
    };
    deadline.current = setTimeout(() => {
      if (current === generation.current) {
        transition('error', undefined, getTranslation(useAgentStore.getState().settings.lang).ttsStartTimeout);
      }
    }, START_LIMIT_MS);
    void invoke('tts_server_start', { modelVersion, fineTunedModelPath }).then(() => {
      if (current === generation.current) timer.current = setTimeout(poll, POLL_MS);
    }, async (error) => {
      if (current !== generation.current) return;
      // A remounted chat may already have a running native server.
      const running = await invoke<boolean>('tts_server_status').catch(() => false);
      if (current !== generation.current) return;
      if (running) transition('running');
      else transition('error', undefined, String(error));
    });
  }, [enabled, transition]);

  useEffect(() => {
    if (!enabled) {
      transition('unknown');
      setInstalled(null);
      setServerLog([]);
      return;
    }
    let disposed = false;
    const unsubscribe: UnlistenFn[] = [];
    function subscribe<T>(event: string, apply: (data: T) => void) {
      if (typeof listen !== 'function') return;
      void listen<T>(event, ({ payload }) => {
        if (!disposed) apply(payload);
      }).then((remove) => {
        if (disposed) remove();
        else unsubscribe.push(remove);
      }).catch(() => { /* Status polling still works without native events. */ });
    }
    subscribe<Started>('tts-server-started', (data) => transition('running', data));
    subscribe('tts-server-stopped', () => transition('stopped'));
    subscribe('tts-server-error', (error) => transition('error', undefined, String(error)));
    subscribe('tts-playback-ended', onPlaybackEnded);
    subscribe<TtsServerLogLine>('tts-server-log', (data) => {
      if (!data || typeof data.line !== 'string' || !data.line) return;
      const entry: TtsServerLogLine = {
        stream: data.stream === 'stderr' || data.stream === 'system' ? data.stream : 'stdout',
        line: data.line, ts: Date.now(),
      };
      setServerLog((prev) => [...prev.slice(-999), entry]);
    });

    const current = generation.current;
    void invoke<boolean>('tts_server_status').catch(() => false).then((running) => {
      if (current === generation.current) transition(running ? 'running' : 'stopped');
    });
    void refreshInstalled();
    return () => {
      disposed = true;
      invalidate();
      installRequest.current = undefined;
      unsubscribe.forEach((remove) => remove());
    };
  }, [enabled, invalidate, onPlaybackEnded, refreshInstalled, transition]);

  return {
    serverStatus, installed, refreshInstalled, startServer,
    serverDevice: details.device ?? '',
    serverModelVersion: details.model_version ?? '',
    serverHalfPrecision: details.half_precision === true,
    lastError, setLastError, clearError: () => setLastError(null),
    serverLog, clearServerLog: () => setServerLog([]),
  };
}
