import { useState } from 'react';
import { getTranslation, type Lang } from '../../utils/i18n';
import { useSettingsDialog } from '../settings/useSettingsDialog';

export function imageLabel(lang: Lang) {
  return lang === 'en' ? 'Image preview' : lang === 'zh-TW' ? '圖片預覽' : '图片预览';
}

export function ImagePreviewDialog({ src, lang, onClose }: { src: string; lang: Lang; onClose: () => void }) {
  const { dialogProps, titleId } = useSettingsDialog(onClose);
  const [failed, setFailed] = useState(false);
  const t = getTranslation(lang);
  return (
    <div
      {...dialogProps}
      className="fixed inset-0 z-[60] flex cursor-zoom-out items-center justify-center bg-overlay outline-none backdrop-blur-sm"
      onClick={onClose}
    >
      <h3 id={titleId} className="sr-only">{imageLabel(lang)}</h3>
      <button
        type="button" className="absolute right-4 top-4 h-9 w-9 rounded-full border border-line bg-base text-xl text-fg shadow-md hover:bg-raised"
        aria-label={t.previewSessionClose}
      >×</button>
      {failed
        ? <p role="alert" className="rounded-xl bg-base p-4 text-sm text-danger">{t.imagePreviewLoadFailed}</p>
        : <img src={src} alt={imageLabel(lang)} onError={() => setFailed(true)} className="max-h-[90vh] max-w-[90vw] rounded-xl object-contain" />}
    </div>
  );
}
