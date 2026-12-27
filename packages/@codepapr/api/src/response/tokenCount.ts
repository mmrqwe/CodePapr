/** Usage counters come from provider JSON and are not runtime type-checked. */
export function readTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

/** Streaming usage fields are cumulative snapshots, not increments. */
export function mergeTokenCounts<T extends object>(previous?: T, next?: T): T | undefined {
  if (!previous || !next) return next ?? previous;
  const merged = { ...previous };
  for (const key of Object.keys(next) as (keyof T)[]) {
    if (readTokenCount(next[key]) !== undefined) merged[key] = next[key];
  }
  return merged;
}
