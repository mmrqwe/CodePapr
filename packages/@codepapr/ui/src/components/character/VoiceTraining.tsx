import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { errorMessage } from '@codepapr/common';
import { generateTrainingScript, sameTrainingSource } from './generateTrainingScript';
import { DEFAULT_REFERENCE_LANG, VOICE_LANGUAGE_SELECT_CLASS, type VoiceFields } from './voiceFields';

type TrainingProgress = { step: string; percent: number; log_line: string; device?: string };
type Generated = { count: number; reused?: boolean; error?: string; failed_count?: number };

/** Mounted once per selected character, including while editing its other tabs. */
export function VoiceTraining({ editing, t, updateVoiceField, onModelReady }: VoiceFields & {
  onModelReady: (modelPath: string) => void;
}) {
  const [finetuneProgress, setFinetuneProgress] = useState(0);
  const [finetuneLog, setFinetuneLog] = useState('');
  const [finetuneRunning, setFinetuneRunning] = useState(false);
  const [finetuneDone, setFinetuneDone] = useState(Boolean(editing.voice?.fineTunedModelPath));
  const [finetuneStep, setFinetuneStep] = useState('');
  const [finetuneDevice, setFinetuneDevice] = useState('');

  const [generateRunning, setGenerateRunning] = useState(false);
  const [generateDone, setGenerateDone] = useState(false);
  const [generateCurrent, setGenerateCurrent] = useState(0);
  const [generateTotal, setGenerateTotal] = useState(0);
  const [generateFailedCount, setGenerateFailedCount] = useState(0);
  const [generateSentence, setGenerateSentence] = useState('');
  const [scriptGenerating, setScriptGenerating] = useState(false);
  const [trainingDataExists, setTrainingDataExists] = useState(false);
  const [generateError, setGenerateError] = useState('');
  const modelReady = useRef(onModelReady);
  modelReady.current = onModelReady;
  const active = useRef(true);
  const pending = useRef(false);
  const latest = useRef(editing);
  latest.current = editing;
  const charId = editing.id;
  const initialModel = useRef(editing.voice?.fineTunedModelPath);

  useEffect(() => {
    active.current = true;
    let cancelled = false;
    let modelFound = Boolean(initialModel.current);
    let generated = false;
    const unlistens: Array<() => void> = [];
    const bind = <T,>(name: string, handle: (payload: T) => void) => {
      void listen<T & { character_id: string }>(name, ({ payload }) => {
        if (!cancelled && payload.character_id === charId) handle(payload);
      }).then((unlisten) => {
        if (cancelled) unlisten();
        else unlistens.push(unlisten);
      }).catch((error) => {
        if (!cancelled) setGenerateError(errorMessage(error));
      });
    };
    const finish = (path: string) => {
      modelFound = true;
      setFinetuneRunning(false);
      setFinetuneDone(true);
      setGenerateError('');
      modelReady.current(path);
    };
    bind<TrainingProgress>('tts-finetune-progress', (data) => {
      setFinetuneDone(false);
      setFinetuneRunning(true);
      setFinetuneProgress(data.percent);
      if (data.log_line) setFinetuneLog(data.log_line);
      setFinetuneStep(data.step);
      if (data.device) setFinetuneDevice(data.device);
    });
    bind<{ model_path: string }>('tts-finetune-done', ({ model_path }) => finish(model_path));
    bind<{ error: string }>('tts-finetune-error', ({ error }) => {
      setFinetuneRunning(false);
      setGenerateError(error);
    });
    bind<{ current: number; total: number; sentence: string }>('tts-generate-progress', (data) => {
      setFinetuneDone(false);
      setGenerateRunning(true);
      setGenerateCurrent(data.current);
      setGenerateTotal(data.total);
      setGenerateSentence(data.sentence);
    });
    bind<Generated>('tts-generate-done', (data) => {
      setGenerateRunning(false);
      if (data.error) {
        setGenerateError(data.error);
        return;
      }
      generated = true;
      setTrainingDataExists(true);
      setGenerateFailedCount(data.failed_count ?? 0);
      setGenerateDone(!data.reused);
      setGenerateCurrent(data.count);
      setGenerateTotal(data.count);
    });

    void invoke<boolean>('tts_check_training_data_exists', { characterId: charId }).then((exists) => {
      if (!cancelled && !generated) setTrainingDataExists(exists);
    }).catch(() => undefined);
    // Training may finish while the modal is closed or another role is selected.
    if (!modelFound) void invoke<string | null>('tts_finetune_status', { characterId: charId }).then((path) => {
      if (!cancelled && !modelFound && typeof path === 'string' && path) finish(path);
    }).catch(() => undefined);
    return () => {
      cancelled = true;
      active.current = false;
      unlistens.forEach((fn) => fn());
    };
  }, [charId]);

  const submit = async (action: 'generate' | 'train' | 'cancel') => {
    if (pending.current) return;
    pending.current = true;
    setGenerateError('');
    try {
      if (action === 'cancel') {
        await invoke('tts_finetune_cancel');
        setFinetuneRunning(false);
      } else if (action === 'train') {
        setFinetuneRunning(true);
        setFinetuneProgress(0);
        setFinetuneLog('');
        setFinetuneStep('');
        setFinetuneDevice('');
        setGenerateDone(false);
        await invoke('tts_finetune_collect_and_start', { characterId: charId });
      } else {
        const voice = editing.voice;
        if (!voice?.referenceSamplePath || !voice.referenceText?.trim()) {
          throw new Error(t.voiceEnableNeedReference);
        }
        setScriptGenerating(true);
        const language = voice.trainingLanguage || DEFAULT_REFERENCE_LANG;
        const script = await generateTrainingScript(editing, language);
        if (!active.current) return;
        if (!sameTrainingSource(editing, latest.current)) throw new Error(t.voiceTrainingChanged);
        if (script.trim().length < 50) throw new Error('Script generation returned empty or too short');
        setScriptGenerating(false);
        setGenerateRunning(true);
        setGenerateDone(false);
        setGenerateCurrent(0);
        setGenerateTotal(0);
        setGenerateSentence('');
        await invoke('tts_generate_training_data', {
          characterId: charId,
          refAudioPath: voice.referenceSamplePath,
          promptText: voice.referenceText,
          promptLanguage: voice.referenceTextLanguage || DEFAULT_REFERENCE_LANG,
          trainingLanguage: language,
          customScript: script,
          force: true,
        });
      }
    } catch (error) {
      if (action === 'generate') {
        setScriptGenerating(false);
        setGenerateRunning(false);
      }
      if (action === 'train') setFinetuneRunning(false);
      setGenerateError(errorMessage(error));
    } finally {
      pending.current = false;
    }
  };

  return (
    <div className="rounded-2xl border border-line bg-base px-5 py-4">
      <div className="flex items-center justify-between mb-3">
        <div>
          <div className="text-sm font-medium text-fg">{t.voiceFinetuneTitle}</div>
          <div className="mt-0.5 text-xs text-fg-muted">{t.voiceFinetuneGenerateHint}</div>
        </div>
      </div>

      {generateError && <p role="alert" className="text-xs text-danger">{generateError}</p>}
      {finetuneDone ? (
        <div className="space-y-2">
          <div className="text-xs text-ok font-medium">{t.voiceFinetuneDone}</div>
          <label className="flex items-center gap-2 cursor-pointer">
            <button
              type="button"
              aria-label={t.voiceFinetuneUseModel}
              aria-pressed={editing.voice?.useFineTuned ?? true}
              onClick={() => updateVoiceField({ useFineTuned: !(editing.voice?.useFineTuned ?? true) })}
              className={`relative w-8 h-4 rounded-full transition-colors ${
                (editing.voice?.useFineTuned ?? true) ? 'bg-ok' : 'bg-slate-600'
              }`}
            >
              <span className={`absolute top-0.5 w-3 h-3 rounded-full bg-white transition-transform ${
                (editing.voice?.useFineTuned ?? true) ? 'translate-x-4.5' : 'translate-x-0.5'
              }`} />
            </button>
            <span className="text-[10px] text-fg-muted">{t.voiceFinetuneUseModel}</span>
          </label>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => { setFinetuneDone(false); setGenerateDone(false); setGenerateError(''); }}
              className="rounded-lg border border-warn-bg bg-warn-bg px-2.5 py-1 text-[10px] text-warn hover:bg-warn-bg transition-colors"
            >
              {t.voiceFinetuneRetrain}
            </button>
          </div>
        </div>
      ) : finetuneRunning ? (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-accent animate-pulse" />
            <span className="text-xs text-accent-text font-medium">
              {finetuneStep === 'preprocess' ? t.voiceFinetunePreprocessStatus : finetuneStep === 'train' ? t.voiceFinetuneTrainStatus : t.voiceFinetunePreparingStatus}
              {finetuneDevice && ` · ${finetuneDevice.toUpperCase()}`}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <div className="flex-1 h-1.5 rounded-full bg-base overflow-hidden">
              <div
                className="h-full rounded-full bg-accent transition-all duration-500"
                style={{ width: `${Math.max(finetuneProgress, 2)}%` }}
              />
            </div>
            <span className="text-[10px] text-fg-muted tabular-nums">{finetuneProgress}%</span>
          </div>
          {finetuneLog && (
            <p className="text-[10px] text-fg-muted leading-tight truncate">{finetuneLog}</p>
          )}
          <p className="text-[10px] text-fg-muted">{t.voiceFinetuneTrainingHint}</p>
          <button
            type="button"
            onClick={() => void submit('cancel')}
            className="rounded-lg border border-danger-bg bg-danger-bg px-2.5 py-1 text-[10px] text-danger hover:bg-danger-bg transition-colors"
          >
            {t.voiceFinetuneCancel}
          </button>
        </div>
      ) : generateRunning ? (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-accent animate-pulse" />
            <span className="text-xs text-fg-soft">{t.voiceFinetuneGenerating}</span>
          </div>
          <div className="flex items-center gap-2">
            <div className="flex-1 h-1.5 rounded-full bg-base overflow-hidden">
              <div
                className="h-full rounded-full bg-accent transition-all duration-300"
                style={{ width: `${generateTotal > 0 ? (generateCurrent / generateTotal) * 100 : 4}%` }}
              />
            </div>
            <span className="text-[10px] text-fg-muted tabular-nums whitespace-nowrap">
              {generateCurrent}/{generateTotal}
            </span>
          </div>
          {generateSentence && (
            <p className="text-[10px] text-fg-muted leading-tight truncate">{generateSentence}</p>
          )}
        </div>
      ) : generateDone ? (
        <div className="space-y-2">
          <p className="text-[10px] text-ok">{t.voiceFinetuneGenerateDone}</p>
          <p className="text-[10px] text-fg-muted">{t.voiceFinetuneGeneratedCount.replace('{{count}}', String(generateTotal))}</p>
          {generateFailedCount > 0 && (
            <p className="text-[10px] text-warn">{t.voiceFinetuneFailedCount.replace('{{failed}}', String(generateFailedCount)).replace('{{total}}', String(generateTotal + generateFailedCount)).replace('{{ok}}', String(generateTotal))}</p>
          )}
          <button
            type="button"
            onClick={() => void submit('train')}
            className="rounded-lg border border-ok-bg bg-ok-bg px-3 py-1.5 text-xs text-ok hover:bg-ok-bg transition-colors"
          >
            {t.voiceFinetuneStartTraining}
          </button>
        </div>
      ) : scriptGenerating ? (
        <div className="flex items-center gap-2">
          <span className="w-2 h-2 rounded-full bg-warn animate-pulse" />
          <span className="text-xs text-warn">{t.voiceFinetuneScriptGenerating}</span>
        </div>
      ) : (
        <div className="space-y-2">
          {trainingDataExists && (
            <p className="text-[10px] text-fg-muted">{t.voiceFinetuneDataExistsHint}</p>
          )}
          <div className="flex items-center gap-2">
            <label htmlFor="voice-training-language" className="text-[10px] text-fg-muted whitespace-nowrap">{t.voiceFinetuneTrainingLanguage}</label>
            <select
              id="voice-training-language"
              value={editing.voice?.trainingLanguage || 'all_zh'}
              onChange={(e) => updateVoiceField({ trainingLanguage: e.target.value })}
              className={VOICE_LANGUAGE_SELECT_CLASS}
            >
              <option value="all_zh">{t.voiceLangZh}</option>
              <option value="all_yue">{t.voiceLangYue}</option>
              <option value="en">{t.voiceLangEn}</option>
              <option value="all_ja">{t.voiceLangJa}</option>
              <option value="all_ko">{t.voiceLangKo}</option>
              <option value="zh">{t.voiceLangZhEn}</option>
              <option value="ja">{t.voiceLangJaEn}</option>
              <option value="auto">{t.voiceLangAuto}</option>
            </select>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => void submit('generate')}
              disabled={scriptGenerating}
              className={`rounded-lg border px-3 py-1.5 text-xs transition-colors ${
                scriptGenerating
                  ? 'border-slate-500/30 bg-slate-500/10 text-fg-muted cursor-not-allowed'
                  : 'border-accent-soft bg-accent-soft text-accent-text hover:bg-accent-soft'
              }`}
            >
              {trainingDataExists ? t.voiceFinetuneRegenerate : t.voiceFinetuneGenerate}
            </button>
            {trainingDataExists && (
              <button
                type="button"
                onClick={() => void submit('train')}
                className="rounded-lg border border-ok-bg bg-ok-bg px-3 py-1.5 text-xs text-ok hover:bg-ok-bg transition-colors"
              >
                {t.voiceFinetuneStartTraining}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
