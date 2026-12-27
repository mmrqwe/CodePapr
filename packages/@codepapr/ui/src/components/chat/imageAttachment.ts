import type { ImagePreview } from '../../store/agentStore';

// File.type can be empty or copied from the extension. Inspect only the first
// twelve bytes, then use the detected type for both the preview and the API.
function imageType(data: string): ImagePreview['mediaType'] | undefined {
  let header: string;
  try { header = atob(data.slice(0, 16)); } catch { return; }
  if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (header.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) return 'image/gif';
  if (header.startsWith('RIFF') && header.slice(8) === 'WEBP') return 'image/webp';
}

export function imagePreviewFromDataUri(uri: string): ImagePreview | null {
  const index = uri.indexOf(',');
  if (!uri.startsWith('data:') || index < 0 || !uri.slice(0, index).endsWith(';base64')) return null;
  const data = uri.slice(index + 1);
  const mediaType = imageType(data);
  if (!mediaType) return null;
  const prefix = 'data:' + mediaType + ';base64,';
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    mediaType, data, dataUri: uri.startsWith(prefix) ? uri : prefix + data,
  };
}

export function readFileAsImagePreview(file: File, signal?: AbortSignal): Promise<ImagePreview | null> {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(null); return; }
    const reader = new FileReader();
    let probe: HTMLImageElement | undefined;
    const abort = () => {
      if (probe) probe.removeAttribute('src');
      else reader.abort();
      finish(null);
    };
    function finish(image: ImagePreview | null) {
      signal?.removeEventListener('abort', abort);
      reader.onload = reader.onabort = reader.onerror = null;
      resolve(image);
    }
    reader.onabort = reader.onerror = () => finish(null);
    reader.onload = async () => {
      try {
        const image = imagePreviewFromDataUri(typeof reader.result === 'string' ? reader.result : '');
        if (!image) { finish(null); return; }
        // A truncated file may have a valid signature. Keep Send locked until
        // the browser can actually display it, without re-encoding the image.
        probe = new Image();
        probe.src = image.dataUri;
        await probe.decode();
        finish(signal?.aborted ? null : image);
      } catch {
        finish(null);
      }
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      reader.readAsDataURL(file);
    } catch {
      finish(null);
    }
  });
}
