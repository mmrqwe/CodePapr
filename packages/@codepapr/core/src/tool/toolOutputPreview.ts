/** Tool budgets are UTF-16 lengths. Move cut points inward at a surrogate pair. */
function splitPair(text: string, index: number) {
  const left = text.charCodeAt(index - 1);
  const right = text.charCodeAt(index);
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}

export function previewSlice(text: string, start: number, end = text.length) {
  return text.slice(splitPair(text, start) ? start + 1 : start, splitPair(text, end) ? end - 1 : end);
}

export function truncatePreview(text: string, limit: number) {
  if (limit <= 0) return '';
  return text.length <= limit ? text : previewSlice(text, 0, limit - 1) + '…';
}

/** Shorten only the preview. Never show a partial filename as a valid read target. */
export function withOutputNotice(preview: string, notice: string, limit: number, path?: string) {
  if (notice.length >= limit) {
    if (notice.length === limit) return notice;
    if (path) return path.length <= limit ? path : '…';
    return truncatePreview(notice, limit);
  }
  const kept = previewSlice(preview, 0, limit - notice.length - 1);
  return kept ? kept + '\n' + notice : notice;
}

type PreviewOptions = { maxLines?: number; headChars?: number; tailChars?: number };

/** Count lines without allocating an array for every line in a large log. */
export function describeOutput(text: string, opts?: PreviewOptions) {
  if (!text) return { lines: 0, preview: '' };
  const maxLines = Math.max(1, Math.floor(opts?.maxLines ?? 3));
  const headChars = opts?.headChars ?? 150;
  const tailChars = opts?.tailChars ?? 150;
  const end = text.endsWith('\n') ? text.length - 1 : text.length;
  let lines = 1;
  let headEnd = 0;
  for (let i = text.indexOf('\n'); i >= 0 && i < end; i = text.indexOf('\n', i + 1)) {
    if (lines === maxLines) headEnd = i;
    lines++;
  }
  if (lines <= maxLines * 2) {
    if (end <= headChars + tailChars) return { lines, preview: `全文 ${lines} 行:\n${text.slice(0, end)}` };
    const body = previewSlice(text, 0, headChars) + '…' + previewSlice(text, end - tailChars, end);
    return { lines, preview: `预览 ${lines} 行:\n${body}` };
  }
  let tailStart = end;
  for (let i = 0; i < maxLines; i++) tailStart = text.lastIndexOf('\n', tailStart - 1);
  const head = truncatePreview(text.slice(0, headEnd), headChars);
  const tail = tailStart + 1 < end - tailChars
    ? '…' + previewSlice(text, end - tailChars, end)
    : text.slice(tailStart + 1, end);
  const preview = `前 ${maxLines} 行:\n${head}\n后 ${maxLines} 行:\n${tail}`;
  return { lines, preview };
}

export function headTailPreview(text: string, opts?: PreviewOptions): string {
  return describeOutput(text, opts).preview;
}
