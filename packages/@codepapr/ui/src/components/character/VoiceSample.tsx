import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { errorMessage } from '@codepapr/common';
import { toast } from '../../store/toastStore';
import type { Lang } from '../../utils/i18n';
import { FieldRow } from './CharacterBasics';
import { DEFAULT_REFERENCE_LANG, VOICE_LANGUAGE_SELECT_CLASS, type VoiceFields } from './voiceFields';

// Keep in sync with tts/reference.rs before creating a base64 copy.
const MAX_REFERENCE_BYTES = 50 * 1024 * 1024;

export interface VoiceSampleProps extends VoiceFields {
  isPersisted: boolean;
  lang: Lang;
  voiceUploading: boolean;
  setVoiceUploading: (uploading: boolean) => void;
}

export function VoiceSample({ editing, t, lang, updateVoiceField, isPersisted, voiceUploading, setVoiceUploading }: VoiceSampleProps) {
  const active = useRef(true);
  const [voiceUploadError, setVoiceUploadError] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ path: string; url: string; loaded: boolean } | null>(null);
  const [previewRetry, setPreviewRetry] = useState(0);
  const [testVoiceError, setTestVoiceError] = useState<string | null>(null);
  const [testVoicePlaying, setTestVoicePlaying] = useState(false);
  const voiceSampleInputRef = useRef<HTMLInputElement | null>(null);
  const sample = editing.voice?.referenceSamplePath;
  const voicePreviewUrl = preview?.path === sample ? preview?.url : undefined;

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  useEffect(() => {
    setReadError(null);
    if (!sample) {
      setPreview(null);
      return;
    }
    let cancelled = false;
    void invoke<string>('tts_read_voice_file', { filePath: sample })
      .then((url) => { if (!cancelled) setPreview({ path: sample, url, loaded: false }); })
      .catch((error) => { if (!cancelled) setReadError(errorMessage(error)); });
    return () => { cancelled = true; };
  }, [sample, previewRetry]);

  const handleVoiceSampleChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || voiceUploading) return;
    if (file.size > MAX_REFERENCE_BYTES) {
      setVoiceUploadError(t.voiceSampleTooLarge);
      return;
    }
    if (!isPersisted) {
      toast.warning(t.characterSaveFirstForVoice);
      return;
    }
    const characterId = editing.id;
    setVoiceUploading(true);
    setVoiceUploadError(null);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error);
        reader.onabort = () => reject(new Error(t.voiceSampleReadFailed));
        reader.onload = () => resolve(String(reader.result));
        reader.readAsDataURL(file);
      });
      if (!active.current) return;
      const path = await invoke<string>('tts_save_voice_file', {
        characterId,
        base64Data: dataUrl,
        extension: file.name.split('.').pop() ?? '',
      });
      if (!active.current) return;
      // Only preview the converted WAV. The original codec may be unsupported
      // by this WebView, and re-uploading identical content reuses its path.
      setPreview(null);
      if (path === sample) setPreviewRetry(n => n + 1);
      setTestVoiceError(null);
      updateVoiceField({ referenceSamplePath: path });
    } catch (error) {
      if (active.current) setVoiceUploadError(errorMessage(error));
    } finally {
      if (active.current) setVoiceUploading(false);
    }
  };

  const getTestTextForLang = (lang: string): string => {
    switch (lang) {
      case 'en': return 'Hello, this is my voice.';
      case 'all_ja': return 'こんにちは、これが私の声です。';
      case 'all_ko': return '안녕하세요, 제 목소리입니다.';
      case 'all_yue': return '你好，呢個係我嘅聲音。';
      default: return '你好，这是我的声音。';
    }
  };
  const handleTestVoice = async () => {
    if (!editing?.voice?.referenceSamplePath) return;
    setTestVoiceError(null);
    setTestVoicePlaying(true);
    try {
      const voice = editing.voice;
      const refLang = voice.referenceTextLanguage || DEFAULT_REFERENCE_LANG;
      const testText = voice.referenceText || getTestTextForLang(refLang);
      const args: Record<string, unknown> = {
        text: testText,
        refAudioPath: voice.referenceSamplePath,
        promptText: voice.referenceText || '',
        promptLanguage: refLang,
        textLanguage: voice.textLanguage || refLang,
        sampleSteps: voice.sampleSteps ?? 8,
        speed: voice.speed ?? 1,
      };
      if (voice.useFineTuned !== false && voice.fineTunedModelPath) {
        args.modelName = voice.fineTunedModelPath;
      } else if (voice.modelName) {
        args.modelName = voice.modelName;
      }
      await invoke('tts_synthesize_and_play', args);
    } catch (e) {
      setTestVoiceError(String(e));
    } finally {
      setTestVoicePlaying(false);
    }
  };

  return (
    <>
      <FieldRow label={t.voiceSampleRef}>
        <div className="rounded-xl border border-line bg-base p-4 space-y-3">
          <ul className="text-[11px] leading-relaxed text-fg-muted space-y-1 list-disc pl-4">
            <li>{t.voiceSampleSpec1}</li>
            <li>{t.voiceSampleSpec2}</li>
            <li>{t.voiceSampleSpec3}</li>
            <li>{t.voiceSampleSpec4}</li>
          </ul>

          {editing.voice?.referenceSamplePath && (
            <div className={`space-y-2 rounded-lg border p-3 ${readError ? 'border-danger-bg' : 'border-ok-bg bg-ok-bg'}`}>
              {readError ? (
                <p role="alert" className="break-words text-xs text-danger">{t.voiceSampleRef} · {readError}</p>
              ) : voicePreviewUrl && preview?.loaded && (
                <span className="text-[11px] font-medium text-ok">✓ {t.voiceSampleLoaded}</span>
              )}
              {voicePreviewUrl && (
                <audio key={sample} controls preload="metadata" src={voicePreviewUrl} className="w-full h-8"
                  onLoadedMetadata={() => setPreview(current => current && current === preview
                    ? { ...current, loaded: true } : current)}
                  onError={() => setReadError(t.voiceSampleReadFailed)} />
              )}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={voiceUploading}
                  onClick={() => {
                    setVoiceUploadError(null);
                    setTestVoiceError(null);
                    updateVoiceField({ enabled: false, referenceSamplePath: undefined, referenceText: '' });
                  }}
                  className="rounded-lg border border-danger-bg px-2.5 py-1 text-[11px] font-medium text-danger hover:border-danger disabled:opacity-50"
                >
                  {t.voiceSampleRemove}
                </button>
                <button
                  type="button"
                  onClick={() => { void handleTestVoice(); }}
                  disabled={testVoicePlaying || voiceUploading}
                  className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    testVoicePlaying || voiceUploading
                      ? 'border-slate-500/30 bg-slate-500/10 text-fg-muted cursor-not-allowed'
                      : 'border-accent-soft bg-accent-soft text-accent-text hover:bg-accent-soft'
                  }`}
                >
                  {testVoicePlaying ? (lang === 'en' ? 'Playing...' : '播放中...') : t.voiceTest}
                </button>
                {testVoiceError && (
                  <button
                    type="button"
                    onClick={() => setTestVoiceError(null)}
                    className="text-[10px] text-danger hover:text-danger max-w-[200px] truncate"
                    title={testVoiceError}
                  >
                    {testVoiceError.length > 40 ? testVoiceError.slice(0, 40) + '...' : testVoiceError}
                  </button>
                )}
              </div>
            </div>
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!isPersisted || voiceUploading}
              title={isPersisted ? undefined : t.characterSaveFirstForVoice}
              onClick={() => {
                if (!isPersisted) {
                  toast.warning(t.characterSaveFirstForVoice);
                  return;
                }
                voiceSampleInputRef.current?.click();
              }}
              className="rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-fg transition-colors hover:border-accent hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
            >
              {voiceUploading ? t.voiceSampleUploading : editing.voice?.referenceSamplePath ? t.voiceSampleReplace : t.voiceSampleUpload}
            </button>
            <input
              ref={voiceSampleInputRef}
              type="file"
              accept=".wav,.mp3,.m4a,.aac,audio/wav,audio/mpeg,audio/mp3,audio/x-wav,audio/aac,audio/x-m4a"
              onChange={handleVoiceSampleChange}
              className="hidden"
            />
          </div>
          {voiceUploadError && (
            <p role="alert" className="break-words text-xs text-danger">
              {t.voiceSampleUploadFailed} {voiceUploadError}
            </p>
          )}
        </div>
      </FieldRow>

      {editing.voice?.referenceSamplePath && (
        <FieldRow label={t.voiceReferenceText}>
          <textarea
            value={editing.voice?.referenceText ?? ''}
            aria-label={t.voiceReferenceText}
            onChange={(e) => {
              const referenceText = e.target.value;
              updateVoiceField(referenceText.trim() ? { referenceText } : { referenceText, enabled: false });
            }}
            placeholder={t.voiceReferenceTextPlaceholder}
            rows={2}
            className="w-full rounded-xl border border-line bg-base px-4 py-3 text-sm leading-relaxed text-fg placeholder:text-fg-muted focus:border-accent-soft focus:outline-none"
          />
          <p className="mt-1 text-[11px] text-fg-muted">{t.voiceReferenceTextHint}</p>
          <div className="flex items-center gap-2 mt-1">
            <label htmlFor="voice-reference-language" className="text-[10px] text-fg-muted whitespace-nowrap">{t.voiceRefLang}</label>
            <select
              id="voice-reference-language"
              value={editing.voice?.referenceTextLanguage || DEFAULT_REFERENCE_LANG}
              onChange={(e) => {
                const newRefLang = e.target.value;
                const oldRefLang = editing.voice?.referenceTextLanguage || DEFAULT_REFERENCE_LANG;
                const currentTextLang = editing.voice?.textLanguage;
                // Auto-sync textLanguage IFF it was following the old reference language
                // (i.e. user never explicitly set a different textLanguage).
                if (!currentTextLang || currentTextLang === oldRefLang) {
                  updateVoiceField({ referenceTextLanguage: newRefLang, textLanguage: newRefLang });
                } else {
                  updateVoiceField({ referenceTextLanguage: newRefLang });
                }
              }}
              className={VOICE_LANGUAGE_SELECT_CLASS}
            >
              <option value="all_zh">{t.voiceLangZh}</option>
              <option value="all_yue">{t.voiceLangYue}</option>
              <option value="en">{t.voiceLangEn}</option>
              <option value="all_ja">{t.voiceLangJa}</option>
              <option value="all_ko">{t.voiceLangKo}</option>
            </select>
          </div>
          <div className="flex items-center gap-2 mt-1">
            <label htmlFor="voice-speaking-language" className="text-[10px] text-fg-muted whitespace-nowrap">{t.voiceSpeakLang}</label>
            <select
              id="voice-speaking-language"
              value={editing.voice?.textLanguage || editing.voice?.referenceTextLanguage || DEFAULT_REFERENCE_LANG}
              onChange={(e) => updateVoiceField({ textLanguage: e.target.value })}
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
        </FieldRow>
      )}
    </>
  );
}
