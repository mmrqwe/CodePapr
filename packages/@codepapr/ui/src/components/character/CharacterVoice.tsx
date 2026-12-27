import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { errorMessage } from '@codepapr/common';
import { toast } from '../../store/toastStore';
import type { TtsPlaybackMode } from '../../utils/characterTypes';
import { FieldRow } from './CharacterBasics';
import { VoiceSample, type VoiceSampleProps } from './VoiceSample';
import { VoiceStorage } from './VoiceStorage';
import { VoiceTraining } from './VoiceTraining';
import { DEFAULT_REFERENCE_LANG } from './voiceFields';

interface VoiceProps extends VoiceSampleProps {
  active: boolean;
  revision: number | null;
  onModelReady: (path: string) => void;
}

// Defer native file reads and subscriptions until the voice tab is first opened.
// After that keep in-flight sample conversions and training across tab changes.
export function CharacterVoice({ active, revision, onModelReady, ...fields }: VoiceProps) {
  const { editing, t, updateVoiceField } = fields;
  const [opened, setOpened] = useState(active);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => { if (active) setOpened(true); }, [active]);
  const [warmupRunning, setWarmupRunning] = useState(false);
  const [warmupBackend, setWarmupBackend] = useState<string | null>(null);
  const [warmupError, setWarmupError] = useState<string | null>(null);
  if (!opened && !active) return null;
  const speedPercent = Math.round((editing.voice?.speed ?? 1) * 100);
  return (
    <div className="space-y-4" hidden={!active}>
      {/* Hero info card explaining how voice cloning works */}
      <div className="rounded-2xl border border-accent-soft bg-accent-soft px-5 py-4">
        <div className="flex items-start gap-3">
          <div className="text-accent-text text-xl leading-none">{'\u{1F50A}'}</div>
          <div className="text-xs leading-relaxed text-fg-soft space-y-1.5">
            <p className="text-sm font-medium text-fg">{t.voiceHowItWorks}</p>
            <p>{t.voiceUsageStep1}</p>
            <p>{t.voiceUsageStep2}</p>
            <p>{t.voiceUsageStep3}</p>
          </div>
        </div>
      </div>

      <div className="flex items-center justify-between rounded-2xl border border-line bg-base px-5 py-3">
        <div>
          <div className="text-sm font-medium text-fg">{t.voiceEnabled}</div>
          <div className="mt-0.5 text-xs text-fg-muted">{t.voiceEnabledDesc}</div>
        </div>
        <button
          type="button"
          aria-label={t.voiceEnabled}
          aria-pressed={editing.voice?.enabled ?? false}
          onClick={() => {
            if (!editing.voice?.enabled) {
              const hasRef = Boolean(editing.voice?.referenceSamplePath);
              const hasTranscript = Boolean(editing.voice?.referenceText?.trim());
              if (!hasRef || !hasTranscript) {
                toast.error(t.voiceEnableNeedReference);
                return;
              }
            }
            updateVoiceField({ enabled: !editing.voice?.enabled });
          }}
          className={`relative inline-flex h-6 w-10 items-center rounded-full transition-colors ${
            editing.voice?.enabled ? 'bg-accent' : 'bg-slate-700'
          }`}
        >
          <span
            className={`inline-block h-4 w-4 rounded-full bg-white transition-transform ${
              editing.voice?.enabled ? 'translate-x-5' : 'translate-x-0.5'
            }`}
          />
        </button>
      </div>

      <FieldRow label={t.voiceEngine}>
        <div className="flex gap-2">
          {(['gpt-sovits'] as const).map((engine) => (
            <button
              key={engine}
              type="button"
              onClick={() => updateVoiceField({ engine })}
              className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                (editing.voice?.engine ?? 'gpt-sovits') === engine
                  ? 'border-accent-soft bg-accent-soft text-accent-text'
                  : 'border-line text-fg-muted hover:text-fg'
              }`}
            >
              {engine === 'gpt-sovits' ? t.voiceEngineGptSovits : engine}
            </button>
          ))}
        </div>
        <p className="mt-1.5 text-[11px] text-fg-muted">
          {t.voiceEngineGptSovitsHint}
        </p>
      </FieldRow>

      <FieldRow label={t.voiceSampleSteps}>
        <div className="flex items-center gap-2">
          {[4, 8, 16].map((steps) => {
            const current = editing.voice?.sampleSteps ?? 8;
            const active = current === steps;
            const labels: Record<number, string> = {
              4: t.voiceSampleStepsFastest,
              8: t.voiceSampleStepsBalanced,
              16: t.voiceSampleStepsHighest,
            };
            return (
              <button
                key={steps}
                type="button"
                onClick={() => updateVoiceField({ sampleSteps: steps })}
                className={`flex-1 rounded-lg border px-2 py-1.5 text-center text-xs transition-colors ${
                  active
                    ? 'border-accent-soft bg-accent-soft text-accent-text'
                    : 'border-line text-fg-muted hover:border-line-strong hover:text-fg'
                }`}
              >
                <div>{steps}</div>
                <div className="text-[10px] opacity-70">{labels[steps]}</div>
              </button>
            );
          })}
        </div>
        <p className="mt-1.5 text-[11px] text-fg-muted">{t.voiceSampleStepsHint}</p>
      </FieldRow>

      <FieldRow label={t.voiceChunkSize}>
        <div className="flex items-center gap-2">
          {[1, 2, 3, 4, 5].map((n) => {
            const current = editing.voice?.sentencesPerChunk ?? 3;
            const active = current === n;
            return (
              <button
                key={n}
                type="button"
                onClick={() => updateVoiceField({ sentencesPerChunk: n })}
                className={`flex-1 rounded-lg border px-2 py-1.5 text-center text-xs transition-colors ${
                  active
                    ? 'border-accent-soft bg-accent-soft text-accent-text'
                    : 'border-line text-fg-muted hover:border-line-strong hover:text-fg'
                }`}
              >
                {n}
              </button>
            );
          })}
        </div>
        <p className="mt-1.5 text-[11px] text-fg-muted">{t.voiceChunkSizeHint}</p>
      </FieldRow>

      <FieldRow label={t.voicePlaybackMode}>
        <select
          aria-label={t.voicePlaybackMode}
          value={editing.voice?.playbackMode ?? 'ws-batch'}
          onChange={(e) => updateVoiceField({ playbackMode: e.target.value as TtsPlaybackMode })}
          className="w-full rounded-xl border border-line bg-base px-3 py-2 text-xs text-fg"
        >
          <option value="ws-batch">{t.voicePlaybackModeWsBatch}</option>
          <option value="streamed-pipeline">{t.voicePlaybackModePipeline}</option>
          <option value="streamed-pcm">{t.voicePlaybackModePcm}</option>
          <option value="whole">{t.voicePlaybackModeWhole}</option>
        </select>
        <p className="mt-1.5 text-[11px] text-fg-muted">
          {(editing.voice?.playbackMode ?? 'ws-batch') === 'whole'
            ? t.voicePlaybackModeWholeHint
            : (editing.voice?.playbackMode ?? 'ws-batch') === 'streamed-pipeline'
              ? t.voicePlaybackModePipelineHint
              : (editing.voice?.playbackMode ?? 'ws-batch') === 'streamed-pcm'
                ? t.voicePlaybackModePcmHint
                : t.voicePlaybackModeWsBatchHint}
        </p>
      </FieldRow>

      <FieldRow label={t.voiceSpeed}>
        <div className="flex items-center gap-3">
          <input
            type="range"
            aria-label={t.voiceSpeed}
            min="50"
            max="200"
            value={speedPercent}
            onChange={(e) => updateVoiceField({ speed: Number(e.target.value) / 100 })}
            className="flex-1 accent-accent"
          />
          <span className="w-12 text-right text-xs font-medium text-fg-soft">
            {speedPercent}%
          </span>
        </div>
      </FieldRow>

      <div className="rounded-2xl border border-line bg-base px-5 py-4">
        <div className="flex items-center justify-between">
          <div>
            <div className="text-sm font-medium text-fg">{t.voiceWarmupTitle}</div>
            <div className="mt-0.5 text-xs text-fg-muted">{t.voiceWarmupHint}</div>
            {(warmupBackend || warmupError) && (
              <div className={`mt-1 text-[11px] ${warmupBackend ? 'text-ok' : 'text-danger'}`}>
                {warmupBackend ? t.voiceWarmupSuccess.replace('{{backend}}', warmupBackend) : warmupError}
              </div>
            )}
          </div>
          <button
            type="button"
            disabled={warmupRunning}
            onClick={async () => {
              setWarmupRunning(true);
              setWarmupBackend(null);
              setWarmupError(null);
              try {
                const running = await invoke<boolean>('tts_server_status').catch(() => false);
                if (!mounted.current) return;
                if (!running) {
                  throw new Error(t.voiceWarmupServerNotRunning);
                }
                const refPath = editing.voice?.referenceSamplePath;
                if (!refPath) {
                  throw new Error(t.voiceWarmupNoRefAudio);
                }
                const wmPromptLang = editing.voice?.referenceTextLanguage || DEFAULT_REFERENCE_LANG;
                const backend = await invoke<string>('tts_warmup_gpu', {
                  refAudioPath: refPath,
                  promptText: editing.voice?.referenceText ?? '',
                  promptLanguage: wmPromptLang,
                });
                setWarmupBackend(backend);
              } catch (e) {
                setWarmupError(errorMessage(e) || t.voiceWarmupFailed);
              } finally {
                setWarmupRunning(false);
              }
            }}
            className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
              warmupRunning
                ? 'border-slate-500/30 bg-slate-500/10 text-fg-muted cursor-not-allowed'
                : 'border-warn-bg bg-warn-bg text-warn hover:bg-warn-bg'
            }`}
          >
            {warmupRunning ? '\u23F3 ' + t.voiceWarmupRunning : t.voiceWarmupButton}
          </button>
        </div>
        <button
          type="button"
          onClick={() => {
            void invoke('tts_reset_audio_device').then(
              () => toast.success(t.ttsResetAudioDevice),
              (e) => toast.error(String(e)),
            );
          }}
          className="mt-3 rounded-lg border border-line px-3 py-1.5 text-[11px] text-fg-muted hover:text-fg hover:border-accent"
        >
          {t.ttsResetAudioDevice}
        </button>
      </div>

      {fields.isPersisted && (
        <VoiceTraining editing={editing} t={t} updateVoiceField={updateVoiceField} onModelReady={onModelReady} />
      )}
      <VoiceSample {...fields} />

      {active && <VoiceStorage key={JSON.stringify([editing.id, revision])} characterId={editing.id} t={t} />}
    </div>
  );
}
