// Match the workspace reader for attachments that never go through Rust.
// Explicit byte order marks win. Only infer UTF-16 when NULs line up on
// one side of the code units, so binary blobs cannot pass as arbitrary text.
function utf16Encoding(bytes: Uint8Array) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  if (bytes.length < 4 || !bytes.includes(0)) return;
  let even = 0;
  let odd = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 0) continue;
    if (i % 2) odd++;
    else even++;
  }
  const dominant = Math.max(even, odd);
  if (dominant * 4 < bytes.length || Math.min(even, odd) * 3 > dominant) return;
  return odd > even ? 'utf-16le' : 'utf-16be';
}

function decode(bytes: Uint8Array, encoding: string) {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function decodeAttachmentText(bytes: Uint8Array): string | null {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return decode(bytes, 'utf-8');
  const wide = utf16Encoding(bytes);
  if (wide) return decode(bytes, wide);
  if (bytes.includes(0)) return null;
  return decode(bytes, 'utf-8') ?? decode(bytes, 'gb18030');
}
