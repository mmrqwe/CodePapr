import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { toast } from '../store/toastStore';
import { useAgentStore } from '../store/agentStore';
import { getTranslation } from '../utils/i18n';
import type { TtsPlaybackMode, VoiceConfig } from '../utils/characterTypes';
import {
  createFeedState, dedupParts, mergeShortSentences, pickSteps, planFeed, sanitizeForSpeech,
  splitSentences, type SpeechSanitizeMode,
} from './useTtsPlayer.helpers';
import { useTtsServer } from './useTtsServer';

export { sanitizeForSpeech } from './useTtsPlayer.helpers';
export type { TtsServerStatus, TtsInstallStatus, TtsServerLogLine } from './useTtsServer';
export type UseTtsPlayerReturn = ReturnType<typeof useTtsPlayer>;

function voiceSettings(voice: VoiceConfig | undefined, interaction: SpeechSanitizeMode) {
  const promptLanguage = voice?.referenceTextLanguage || 'all_zh';
  const fineTuned = voice?.useFineTuned !== false ? voice?.fineTunedModelPath || '' : '';
  return {
    interaction,
    mode: voice?.playbackMode ?? 'ws-batch',
    steps: Math.max(4, Math.min(32, voice?.sampleSteps || 8)),
    batch: Math.max(1, Math.min(5, Math.floor(voice?.sentencesPerChunk || 3))),
    params: {
      modelName: fineTuned || voice?.modelName || undefined,
      speed: Math.max(0.5, Math.min(2, voice?.speed || 1)),
      refAudioPath: voice?.referenceSamplePath,
      promptText: voice?.referenceText ?? '',
      promptLanguage,
      textLanguage: voice?.textLanguage || promptLanguage,
    },
  };
}

function speechParts(raw: string, mode: TtsPlaybackMode, interaction: SpeechSanitizeMode): string[] {
  const cleaned = sanitizeForSpeech(raw, interaction);
  if (!cleaned) return [];
  if (mode === 'whole') return [cleaned];
  const { sentences, lastEnd } = splitSentences(cleaned);
  const remainder = cleaned.slice(lastEnd).trim();
  if (remainder) sentences.push(remainder);
  return mergeShortSentences(sentences);
}

export function useTtsPlayer(enabled = true, voice?: VoiceConfig, interaction: SpeechSanitizeMode = 'persona') {
  const config = useRef(voiceSettings(voice, interaction));
  const queue = useRef<string[]>([]);
  const processing = useRef(false);
  const feed = useRef(createFeedState());
  const stoppedId = useRef<string | undefined>(undefined);
  const reset = useRef<Promise<void> | null>(null);
  const interrupt = useRef<() => void>();
  const playback = useRef<{ timer?: ReturnType<typeof setTimeout> }>();
  const failures = useRef(0);
  const cooldownUntil = useRef(0);
  const [isPlaying, setPlaying] = useState(false);
  const [volume, setVolumeState] = useState(1);
  const clearPlayback = useCallback(() => {
    clearTimeout(playback.current?.timer);
    playback.current = undefined;
  }, []);
  const onEnded = useCallback(() => {
    if (queue.current.length || processing.current) return;
    clearPlayback();
    setPlaying(false);
  }, [clearPlayback]);
  const server = useTtsServer(enabled, onEnded);
  const { setLastError, serverStatus, serverDevice } = server;
  const firstSynthHint = useRef(false);
  const pcmFallbackWarned = useRef(false);

  useLayoutEffect(() => {
    config.current = voiceSettings(voice, interaction);
  }, [voice, interaction]);

  const fineTunedModel = voice?.useFineTuned === false ? '' : voice?.fineTunedModelPath ?? '';
  const loadedModel = useRef('');
  useEffect(() => {
    if (serverStatus !== 'running') {
      loadedModel.current = '';
      firstSynthHint.current = false;
      return;
    }
    firstSynthHint.current = serverDevice === 'mps';
    if (loadedModel.current === fineTunedModel) return;
    loadedModel.current = fineTunedModel;
    // Each synthesis also includes the selected model, so a failed preload
    // can be retried naturally by the next utterance.
    void invoke('tts_set_model', { modelName: fineTunedModel }).catch(() => {});
  }, [serverStatus, serverDevice, fineTunedModel]);

  const setVolume = useCallback((value: number) => {
    const next = Math.max(0, Math.min(2, value));
    setVolumeState(next);
    void invoke('tts_set_volume', { volume: next }).catch(() => {});
  }, []);

  const synthesize = useCallback(async (parts: string[], mode: TtsPlaybackMode) => {
    if (firstSynthHint.current) {
      firstSynthHint.current = false;
      toast.info(getTranslation(useAgentStore.getState().settings.lang).ttsFirstSynthHint, { durationMs: 8000 });
    }
    const { steps, params } = config.current;
    const args = { ...params, sampleSteps: Math.max(...parts.map((part) => pickSteps(part, steps))) };
    if (mode === 'ws-batch') {
      await invoke('tts_synthesize_batch_ws', { ...args, sentences: parts });
      return;
    }
    const generation = reset.current;
    const text = parts[0];
    try {
      await invoke('tts_synthesize_and_play', { ...args, text, playbackMode: mode });
    } catch (error) {
      if (mode !== 'streamed-pcm' || reset.current !== generation) throw error;
      if (!pcmFallbackWarned.current) {
        pcmFallbackWarned.current = true;
        console.warn('[tts] streamed-pcm failed, falling back to streamed-pipeline:', error);
      }
      await invoke('tts_synthesize_and_play', { ...args, text, playbackMode: 'streamed-pipeline' });
    }
  }, []);

  // One consumer owns all pending speech. Stop, skip and replay change the
  // native playback generation. Late failures then belong to a discarded batch.
  const drain = useCallback(async () => {
    if (processing.current) return;
    processing.current = true;
    try {
      while (queue.current.length) {
        const generation = reset.current;
        if (generation) await generation;
        if (reset.current !== generation || !queue.current.length) continue;
        const { mode, batch } = config.current;
        const parts = queue.current.splice(0, mode === 'ws-batch' ? batch : 1);
        try {
          // A cancelled native request may settle long after playback stops.
          // Let the next batch wait for the stop acknowledgement alone.
          const interrupted = new Promise<void>(resolve => { interrupt.current = resolve; });
          await Promise.race([synthesize(parts, mode), interrupted]);
          if (reset.current !== generation) continue;
          failures.current = 0;
          setLastError(null);
        } catch (error) {
          if (reset.current !== generation || String(error).includes('Synthesis cancelled by user')) continue;
          setLastError(String(error));
          if (++failures.current >= 3) {
            // A broken voice configuration does not mean the server stopped.
            // Pause automatic synthesis for ten seconds. Manual replay may retry.
            queue.current = [];
            cooldownUntil.current = Date.now() + 10_000;
          }
        } finally {
          interrupt.current = undefined;
        }
      }
    } finally {
      processing.current = false;
      const current = playback.current;
      if (current) {
        const check = async () => {
          const playing = await invoke<boolean>('tts_is_playing').catch(() => false);
          if (current !== playback.current) return;
          if (!playing) onEnded();
          // A short clip can start and finish between the native watcher's
          // 250 ms samples. Check once more, leaving long clips to its event.
          else if (!current.timer) current.timer = setTimeout(check, 500);
        };
        void check();
      }
    }
  }, [synthesize, setLastError, onEnded]);

  const enqueue = useCallback((text: string) => {
    const { interaction, mode } = config.current;
    const parts = speechParts(text, mode, interaction);
    const { kept, lastEnqueued } = dedupParts(parts, feed.current.lastEnqueued);
    feed.current.lastEnqueued = lastEnqueued;
    if (!kept.length) return;
    for (const part of kept) queue.current.push(part);
    clearPlayback();
    playback.current = {};
    setPlaying(true);
    void drain();
  }, [clearPlayback, drain]);

  const feedStream = useCallback((text: string, final = false, id?: string) => {
    if (!enabled || !text || (id !== undefined && stoppedId.current === id)) return;
    stoppedId.current = undefined;
    const mode = config.current.mode === 'whole' ? 'whole' : 'streaming';
    const { state, action } = planFeed(feed.current, text, final, id, mode);
    feed.current = state;
    if (action.type === 'noop' || Date.now() < cooldownUntil.current) return;
    if (cooldownUntil.current) {
      failures.current = 0;
      cooldownUntil.current = 0;
    }
    enqueue(action.chunkToSpeak);
  }, [enabled, enqueue]);

  const skip = useCallback(() => {
    if (!enabled) return;
    reset.current = invoke<void>('tts_stop_playback').catch(() => {});
    interrupt.current?.();
    if (!queue.current.length) {
      clearPlayback();
      setPlaying(false);
    }
  }, [enabled, clearPlayback]);

  const stop = useCallback(() => {
    queue.current = [];
    stoppedId.current = feed.current.lastMessageId ?? stoppedId.current;
    feed.current = createFeedState();
    failures.current = 0;
    cooldownUntil.current = 0;
    skip();
  }, [skip]);

  const replayText = useCallback((text: string) => {
    if (!enabled || !text) return;
    stop();
    enqueue(text);
  }, [enabled, stop, enqueue]);

  useEffect(() => {
    if (enabled) return stop;
  }, [enabled, stop]);

  return { ...server, isPlaying, volume, setVolume, feedStream, stop, skip, replayText };
}
