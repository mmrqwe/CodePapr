import { useLayoutEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { Lang, UIToolInvocation } from '../../store/internals/types';
import { chatImageAssetSrc } from '../../utils/chatImageStore';

const labels = {
  en: { image: 'Generated image', speech: 'AI-generated speech', load: 'Load audio', failed: 'Audio could not be loaded', transcript: 'Transcription' },
  'zh-CN': { image: '生成的图片', speech: 'AI 生成的语音', load: '加载音频', failed: '无法加载音频', transcript: '音频转写' },
  'zh-TW': { image: '生成的圖片', speech: 'AI 生成的語音', load: '載入音訊', failed: '無法載入音訊', transcript: '音訊轉寫' },
};

type MediaResult = { kind: 'image' | 'speech'; path: string } | { kind: 'transcript'; text: string };

function readMediaResult(tool: UIToolInvocation): MediaResult | null {
  if (tool.name !== 'media' || tool.status !== 'success' || !tool.output) return null;
  try {
    const result = JSON.parse(tool.output);
    if (result?.kind === 'transcript' && typeof result.text === 'string') return result;
    if (typeof result?.path !== 'string') return null;
    if (result.kind === 'image' && /^\.CodePapr\/chat-images\/[a-z\d-]+\.png$/.test(result.path)) return result;
    if (result.kind === 'speech' && /^\.CodePapr\/agent-media\/[a-f\d]{32}\.mp3$/.test(result.path)) return result;
  } catch {
    // Sanitized or legacy transcript text remains available in tool details.
  }
  return null;
}

function SpeechResult({ workspacePath, path, copy }: { workspacePath: string; path: string; copy: typeof labels.en }) {
  const player = useRef<HTMLAudioElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const [src, setSrc] = useState('');
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  useLayoutEffect(() => {
    const audio = player.current;
    if (!loading && restoreFocus.current) {
      restoreFocus.current = false;
      if (document.activeElement === document.body) (audio ?? button.current)?.focus({ preventScroll: true });
    }
    return () => { if (audio && !audio.paused) audio.pause(); };
  }, [src, loading]);
  async function loadAudio() {
    restoreFocus.current = document.activeElement === button.current;
    setLoading(true);
    setFailed(false);
    try {
      const result = await invoke<{ mediaType: string; data: string }>('read_agent_audio', { workspacePath, relativePath: path });
      if (result.mediaType !== 'audio/mpeg' || !/^[A-Za-z\d+/]+=*$/.test(result.data)) throw new Error('Invalid speech data');
      setSrc(`data:audio/mpeg;base64,${result.data}`);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }
  return (
    <div className="mb-2 text-sm">
      <p className="mb-1 text-xs text-fg-muted">{copy.speech}</p>
      {src ? <audio ref={player} className="max-w-full" controls tabIndex={0} preload="none" aria-label={copy.speech} src={src}
        onError={() => {
          restoreFocus.current = document.activeElement === player.current;
          setSrc('');
          setFailed(true);
        }} /> : (
        <button ref={button} type="button" disabled={loading} onClick={() => void loadAudio()} className="rounded border border-line px-2 py-1">
          {copy.load}
        </button>
      )}
      {failed && <p role="status" className="text-xs text-danger">{copy.failed}</p>}
    </div>
  );
}

export function AgentMediaResults({ tools, workspacePath, lang, onPreviewImage }: {
  tools?: UIToolInvocation[];
  workspacePath: string;
  lang?: Lang;
  onPreviewImage?: (src: string) => void;
}) {
  const copy = labels[lang ?? 'zh-CN'];
  return tools?.map((tool) => {
    const result = readMediaResult(tool);
    if (!result) return null;
    if (result.kind === 'transcript') return (
      <details key={tool.id} className="mb-2 text-sm">
        <summary className="cursor-pointer">{copy.transcript}</summary>
        <p className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap select-text">{result.text}</p>
      </details>
    );
    if (result.kind === 'speech') return <SpeechResult key={JSON.stringify([workspacePath, tool.id, result.path])}
      workspacePath={workspacePath} path={result.path} copy={copy} />;
    const src = chatImageAssetSrc(workspacePath, result.path);
    if (!src) return null;
    return (
      <button key={tool.id} type="button" onClick={() => onPreviewImage?.(src)} className="mb-2 block rounded-lg border border-line">
        <img src={src} alt={copy.image} className="max-h-72 rounded-lg object-contain" />
      </button>
    );
  });
}
