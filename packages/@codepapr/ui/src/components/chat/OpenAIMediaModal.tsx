import { useEffect, useRef, useState, type FormEvent } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { OpenAIMediaClient } from '@codepapr/api';
import type { Lang, Settings } from '../../store/internals/types';
import { MAX_IMAGE_BYTES } from './utils';

const copy = {
  en: {
    title: 'OpenAI Media', close: 'Close', profile: 'OpenAI profile', config: 'Set up an OpenAI API profile in Settings.',
    settings: 'Open Settings', image: 'Generate image', speech: 'Generate speech', transcript: 'Transcribe audio',
    tools: { image: 'Image', speech: 'Speech', transcript: 'Transcription' },
    prompt: 'Image description', text: 'Text to read', input: 'Audio file', running: 'Working…', stop: 'Cancel request',
    insert: 'Insert into draft', attach: 'Attach to chat', save: 'Save file', saved: 'File saved',
    output: 'Generated image', saveError: 'Could not save the file.', audio: 'AI-generated voice',
    error: 'OpenAI could not complete the request.',
  },
  'zh-CN': {
    title: 'OpenAI 媒体', close: '关闭', profile: 'OpenAI 配置', config: '请先在设置中添加 OpenAI 官方 API 配置。',
    settings: '打开设置', image: '生成图片', speech: '文字转语音', transcript: '音频转文字',
    tools: { image: '图片', speech: '朗读', transcript: '转写' },
    prompt: '描述要生成的图片', text: '要朗读的文字', input: '音频文件', running: '处理中…', stop: '取消请求',
    insert: '插入草稿', attach: '附加到对话', save: '保存文件', saved: '文件已保存',
    output: '生成的图片', saveError: '无法保存文件。', audio: 'AI 生成的语音',
    error: 'OpenAI 未能完成请求。',
  },
  'zh-TW': {
    title: 'OpenAI 媒體', close: '關閉', profile: 'OpenAI 設定', config: '請先在設定中新增 OpenAI 官方 API 設定。',
    settings: '開啟設定', image: '生成圖片', speech: '文字轉語音', transcript: '音訊轉文字',
    tools: { image: '圖片', speech: '朗讀', transcript: '轉寫' },
    prompt: '描述要生成的圖片', text: '要朗讀的文字', input: '音訊檔案', running: '處理中…', stop: '取消請求',
    insert: '插入草稿', attach: '附加到對話', save: '儲存檔案', saved: '檔案已儲存',
    output: '生成的圖片', saveError: '無法儲存檔案。', audio: 'AI 生成的語音',
    error: 'OpenAI 未能完成請求。',
  },
};

export const openAIMediaTitle = (lang?: Lang) => copy[lang ?? 'zh-CN'].title;

const actions = ['image', 'speech', 'transcript'] as const;
type Action = (typeof actions)[number];
type MediaFile = { type: 'image' | 'speech'; file: File; url: string };
type Result = MediaFile | { type: 'transcript'; text: string };

function allowsOfficialMedia(baseURL: string): boolean {
  try {
    const url = new URL(baseURL);
    return url.origin === 'https://api.openai.com' && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function getOpenAIMediaProfiles(settings: Pick<Settings, 'modelProfiles' | 'primaryProfileId'>) {
  const profiles = (settings.modelProfiles ?? []).filter((profile) =>
    profile.apiMode === 'custom' && profile.apiFormat !== 'claude'
    && profile.apiKey.trim() && allowsOfficialMedia(profile.baseURL));
  const primary = profiles.findIndex((profile) => profile.id === settings.primaryProfileId);
  if (primary > 0) profiles.unshift(profiles.splice(primary, 1)[0]);
  return profiles;
}

function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

const button = 'rounded-lg border border-line px-3 py-1.5 text-sm hover:bg-base disabled:opacity-50';

interface Props {
  settings: Pick<Settings, 'modelProfiles' | 'primaryProfileId' | 'lang'>;
  onClose: () => void;
  onOpenSettings: () => void;
  onInsertText: (text: string) => void;
  onAttachImage: (dataUri: string) => void;
}

export function OpenAIMediaModal({ settings, onClose, onOpenSettings, onInsertText, onAttachImage }: Props) {
  const t = copy[settings.lang ?? 'zh-CN'];
  const profiles = getOpenAIMediaProfiles(settings);
  const [profileId, setProfileId] = useState('');
  const profile = profiles.find(({ id }) => id === profileId) ?? profiles[0];
  const [action, setAction] = useState<Action>('image');
  const [text, setText] = useState('');
  const [audio, setAudio] = useState<File>();
  const [result, setResult] = useState<Result>();
  const [running, setRunning] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const objectUrl = useRef<string | null>(null);

  function clearPreview() {
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
    objectUrl.current = null;
  }

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => {
      element?.close();
      request.current?.abort();
      clearPreview();
    };
  }, []);

  async function run(event: FormEvent) {
    event.preventDefault();
    if (!profile || request.current || (action === 'transcript' ? !audio : !text.trim())) return;
    clearPreview();
    setResult(undefined);
    setError('');
    setSaved(false);
    setRunning(true);
    const controller = new AbortController();
    request.current = controller;
    const signal = controller.signal;
    try {
      const client = new OpenAIMediaClient({ apiKey: profile.apiKey });
      if (action === 'transcript' && audio) {
        const transcript = await client.transcribeAudio(audio, signal);
        if (!signal.aborted) setResult({ type: 'transcript', text: transcript });
      } else if (action !== 'transcript') {
        const blob = await (action === 'image'
          ? client.generateImage(text.trim(), signal)
          : client.synthesizeSpeech(text.trim(), signal));
        if (signal.aborted) return;
        const extension = action === 'image' ? 'png' : 'mp3';
        const file = new File([blob], `openai-${action}.${extension}`, { type: blob.type });
        const url = action === 'image' ? await dataUrl(file) : URL.createObjectURL(file);
        if (action === 'speech') objectUrl.current = url;
        if (!signal.aborted) setResult({ type: action, file, url });
      }
    } catch (cause) {
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : t.error);
    } finally {
      request.current = null;
      if (dialog.current?.open) setRunning(false);
    }
  }

  async function saveFile(media: MediaFile) {
    if (!isTauri()) return;
    setSaving(true);
    setError('');
    setSaved(false);
    try {
      const url = media.type === 'image' ? media.url : await dataUrl(media.file);
      setSaved(await invoke<boolean>('export_media_file', {
        kind: media.type, title: t.save, content: url.slice(url.indexOf(',') + 1),
      }));
    } catch {
      setError(t.saveError);
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      aria-label={t.title}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      className="m-auto w-11/12 max-w-lg max-h-[90vh] overflow-auto rounded-2xl border border-line bg-raised p-5 text-fg shadow-xl backdrop:bg-overlay"
    >
      <div className="mb-4 flex items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">{t.title}</h2>
        <button type="button" className={button} onClick={onClose}>{t.close}</button>
      </div>
      {!profile ? (
        <div className="space-y-3">
          <p className="text-sm text-fg-muted">{t.config}</p>
          <button type="button" className={button} onClick={onOpenSettings}>{t.settings}</button>
        </div>
      ) : (
        <form className="space-y-4" onSubmit={(event) => void run(event)}>
          {profiles.length > 1 && (
            <label className="flex flex-col gap-1 text-sm">
              {t.profile}
              <select className="rounded-lg border border-line bg-base p-2" value={profile.id} disabled={running} onChange={(event) => setProfileId(event.target.value)}>
                {profiles.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
              </select>
            </label>
          )}
          <div className="flex flex-wrap gap-2">
            {actions.map((option) => (
              <button key={option} type="button" className={`${button} ${action === option ? 'bg-accent-soft text-accent-text' : ''}`}
                disabled={running || saving} aria-pressed={action === option} onClick={() => {
                  if (action === option) return;
                  clearPreview();
                  setAction(option);
                  setResult(undefined);
                  setAudio(undefined);
                  setText('');
                  setError('');
                  setSaved(false);
                }}>
                {t.tools[option]}
              </button>
            ))}
          </div>
          {action === 'transcript' ? (
            <label className="flex flex-col gap-1 text-sm">
              {t.input}
              <input type="file" accept=".flac,.mp3,.mp4,.mpeg,.mpga,.m4a,.ogg,.wav,.webm"
                disabled={running} onChange={(event) => setAudio(event.target.files?.[0])} />
            </label>
          ) : (
            <label className="flex flex-col gap-1 text-sm">
              {action === 'image' ? t.prompt : t.text}
              <textarea className="min-h-24 resize-y rounded-lg border border-line bg-base p-2"
                value={text} disabled={running} onChange={(event) => setText(event.target.value)} />
            </label>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" className={`${button} bg-accent-soft text-accent-text`}
              disabled={running || saving || (action === 'transcript' ? !audio : !text.trim())}>
              {running ? t.running : t[action]}
            </button>
            {running && <button type="button" className={button} onClick={() => request.current?.abort()}>{t.stop}</button>}
          </div>
          {error && <p role="alert" className="text-sm text-fg">{error}</p>}
          {result && (
            <div className="space-y-2 border-t border-line pt-4">
              {result.type === 'transcript' ? (
                <>
                  <p className="whitespace-pre-wrap text-sm">{result.text}</p>
                  <button type="button" className={button} onClick={() => onInsertText(result.text)}>{t.insert}</button>
                </>
              ) : (
                <>
                  {result.type === 'image' ? <img src={result.url} alt={t.output} className="max-h-[42vh] rounded-lg object-contain" />
                    : <audio aria-label={t.audio} controls src={result.url} className="w-full">{t.audio}</audio>}
                  {result.type === 'speech' && <p className="text-xs text-fg-muted">{t.audio}</p>}
                  <div className="flex flex-wrap items-center gap-2">
                    {isTauri() ?
                      <button type="button" className={button} disabled={saving} onClick={() => void saveFile(result)}>{t.save}</button>
                      : <a className={button} href={result.url} download={result.file.name}>{t.save}</a>}
                    {result.type === 'image' && result.file.size <= MAX_IMAGE_BYTES
                      && <button type="button" className={button} onClick={() => onAttachImage(result.url)}>{t.attach}</button>}
                    {saved && <span role="status" className="text-sm text-fg-muted">{t.saved}</span>}
                  </div>
                </>
              )}
            </div>
          )}
        </form>
      )}
    </dialog>
  );
}
