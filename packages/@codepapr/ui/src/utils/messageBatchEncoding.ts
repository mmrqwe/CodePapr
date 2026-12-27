import { sha256, sortedStringify } from '@codepapr/common';

export const MAX_PREFIX_CHARS = 8 * 1024 * 1024;

export async function digestCanonical(canonical: string): Promise<string> {
  try {
    const bytes = new TextEncoder().encode(canonical);
    const result = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(result), (byte) => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    // Some desktop webviews expose SubtleCrypto but reject digest operations.
    return sha256(canonical);
  }
}

type Prefix = { raw: string; canonical: string };

/** Reuse only the previous batch's unchanged rows during a burst of writes.
 * Leave the final row out because streaming can still update it in place. */
export function createBatchEncoder() {
  let previous: Prefix | undefined;
  return (json: string) => {
    const prefix = previous && json.startsWith(previous.raw) ? previous : undefined;
    previous = undefined;
    const rows: unknown[] = JSON.parse(prefix ? '[' + json.slice(prefix.raw.length) : json);
    const tail = sortedStringify(rows);
    const canonical = prefix ? prefix.canonical + tail.slice(1) : tail;
    if (rows.length && json.length <= MAX_PREFIX_CHARS) {
      // Input came from JSON.stringify. Sorting object keys changes neither
      // the encoded length nor the comma immediately before the final row.
      const end = json.length - 1 - JSON.stringify(rows.at(-1)).length;
      if (end > 1 && json[end - 1] === ',' && canonical[end - 1] === ',') {
        previous = { raw: json.slice(0, end), canonical: canonical.slice(0, end) };
      }
    }
    return canonical;
  };
}
