// Keep messages bounded by both file count and expected source bytes. A
// large individual source gets its own request and the configured read limit.
export function graphBatches<T>(
  sources: T[], maxFiles: number, size: (source: T) => number, maxBytes = 4_000_000,
) {
  const batches: T[][] = [];
  let current: T[] = [];
  let bytes = 0;
  for (const source of sources) {
    const next = size(source);
    if (current.length && (current.length >= maxFiles || bytes + next > maxBytes)) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(source);
    bytes += next;
  }
  if (current.length) batches.push(current);
  return batches;
}
