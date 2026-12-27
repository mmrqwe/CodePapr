import { useState } from 'react';
import type { IImageContent } from '@codepapr/types';
import { chatImageDisplaySrc } from '../../utils/chatImageStore';
import { getTranslation, type Lang } from '../../utils/i18n';
import { imageLabel } from './ImagePreviewDialog';

type Props = {
  images: IImageContent[];
  lang: Lang;
  workspacePath: string;
  onPreview?: (src: string) => void;
};

function Thumbnail({ src, label, retry, onPreview }: {
  src: string; label: string; retry: string; onPreview: Props['onPreview'];
}) {
  const [failed, setFailed] = useState('');
  const unavailable = failed === src;
  return (
    <button
      type="button" aria-label={unavailable ? label + ' · ' + retry : label}
      className="h-20 w-20 rounded-lg border border-line-strong text-xs transition-opacity hover:opacity-80"
      onClick={() => unavailable ? setFailed('') : onPreview?.(src)}
    >
      {unavailable ? retry : (
        <img src={src} alt="" className="h-full w-full cursor-zoom-in rounded-lg object-cover" onError={() => setFailed(src)} />
      )}
    </button>
  );
}

export function ChatHistoryImages({ images, workspacePath, lang, onPreview }: Props) {
  const t = getTranslation(lang);
  // A user message is appended only after its images finish saving. The
  // session database stores paths, so inline-only images cannot be reloaded.
  const temporary = images.flatMap((image, index) => image.data && !image.path ? [index + 1] : []);
  return (
    <div className="mb-2 flex flex-wrap gap-2">
      {images.map((image, index) => {
        const src = chatImageDisplaySrc(workspacePath, image);
        const label = imageLabel(lang) + ' ' + (index + 1);
        return src ? (
          <Thumbnail key={index} src={src} label={label} retry={t.chatImageReload} onPreview={onPreview} />
        ) : <span key={index} className="text-xs">{label} · {t.imagePreviewLoadFailed}</span>;
      })}
      {temporary.length > 0 && (
        <p role="status" className="w-full rounded bg-warn-bg px-2 py-1 text-xs text-warn">
          {t.chatImagesTemporary.replace('{images}', temporary.join(lang === 'en' ? ', ' : '、'))}
        </p>
      )}
    </div>
  );
}
