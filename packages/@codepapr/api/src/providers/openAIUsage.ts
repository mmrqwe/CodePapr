import { mergeTokenCounts, readTokenCount } from '../response/tokenCount';

interface OpenAICacheDetails {
  cached_tokens?: number;
  cache_write_tokens?: number;
  cache_write_tokens_details?: {
    ttl_30m_tokens?: number;
    ttl_12h_tokens?: number;
  };
}

export interface OpenAICompatibleUsage {
  input_tokens?: number;
  output_tokens?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  input_tokens_details?: OpenAICacheDetails;
  prompt_tokens_details?: OpenAICacheDetails;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number;
  cache_hit_tokens?: number;
  cache_miss_tokens?: number;
}

/** Some Chat Completions gateways forward DeepSeek's prompt buckets verbatim. */
export function promptCacheBuckets(usage?: OpenAICompatibleUsage, total = readTokenCount(usage?.prompt_tokens)) {
  const count = (value: unknown) => {
    const n = readTokenCount(value);
    return total !== undefined && n !== undefined && n > total ? undefined : n;
  };
  // A known total and a native miss count also establish hits. Legacy
  // gateways sometimes include a placeholder zero for the opposite bucket.
  const nativeMiss = count(usage?.prompt_cache_miss_tokens);
  const hit = count(usage?.prompt_cache_hit_tokens)
    ?? (total !== undefined && nativeMiss !== undefined ? total - nativeMiss : count(usage?.cache_hit_tokens));
  const miss = nativeMiss ?? count(usage?.cache_miss_tokens);
  if (total === undefined) return { hit, miss };
  if (hit !== undefined) return { hit, miss: total - hit };
  return { hit: miss === undefined ? undefined : total - miss, miss };
}

function mergeCacheDetails(previous?: OpenAICacheDetails, next?: OpenAICacheDetails) {
  if (!previous || !next) return next ?? previous;
  return {
    ...mergeTokenCounts(previous, next),
    cache_write_tokens_details: mergeTokenCounts(previous.cache_write_tokens_details, next.cache_write_tokens_details),
  };
}

export function mergeOpenAIUsage(previous: OpenAICompatibleUsage | undefined, next: OpenAICompatibleUsage) {
  if (!previous) return next;
  return {
    ...mergeTokenCounts(previous, next),
    input_tokens_details: mergeCacheDetails(previous.input_tokens_details, next.input_tokens_details),
    prompt_tokens_details: mergeCacheDetails(previous.prompt_tokens_details, next.prompt_tokens_details),
  };
}

function nestedCacheWrites(details?: OpenAICacheDetails): number {
  const breakdown = details?.cache_write_tokens_details;
  const ttlTotal = (readTokenCount(breakdown?.ttl_30m_tokens) ?? 0) +
    (readTokenCount(breakdown?.ttl_12h_tokens) ?? 0);
  return readTokenCount(details?.cache_write_tokens) ?? readTokenCount(ttlTotal) ?? 0;
}

/** Normalize to three disjoint input buckets consumed by CacheValidator. */
export function normalizeOpenAICompatibleUsage(usage?: OpenAICompatibleUsage) {
  const inputTokens = readTokenCount(usage?.input_tokens);
  const outputTokens = readTokenCount(usage?.output_tokens) ?? readTokenCount(usage?.completion_tokens);
  const promptTokens = readTokenCount(usage?.prompt_tokens);
  const total = readTokenCount(usage?.total_tokens);
  const inferredPrompt = total !== undefined && outputTokens !== undefined ? readTokenCount(total - outputTokens) : undefined;
  const knownPrompt = promptTokens ?? inferredPrompt;
  const inputDetails = usage?.input_tokens_details;
  const promptDetails = usage?.prompt_tokens_details;
  const nestedRead = readTokenCount(inputDetails?.cached_tokens) ?? readTokenCount(promptDetails?.cached_tokens);
  const nestedWrite = nestedCacheWrites(inputDetails) || nestedCacheWrites(promptDetails);
  const separateRead = readTokenCount(usage?.cache_read_input_tokens);
  const relay = nestedRead === undefined && separateRead === undefined ? promptCacheBuckets(usage, knownPrompt) : undefined;
  let cacheRead = nestedRead || separateRead || relay?.hit || 0;
  let cacheWrite = nestedWrite || readTokenCount(usage?.cache_creation_input_tokens) || 0;

  // OpenAI includes nested cache buckets in input/prompt_tokens. Some relays
  // send separate Claude-style buckets with already-uncached input_tokens,
  // and may also include empty nested details.
  const inputTotal = inputTokens ?? knownPrompt;
  // Count the cache only once when a relay also sends the inclusive total
  // or when its explicit hit and miss buckets identify input_tokens as net.
  const alreadyNet = inputTokens !== undefined && (knownPrompt === inputTokens + cacheRead + cacheWrite
    || (knownPrompt === undefined && relay?.miss === inputTokens + cacheWrite));
  const includesCache = !alreadyNet && (inputTokens === undefined || !!nestedRead || nestedWrite > 0
    || relay?.hit !== undefined || (inputTokens === promptTokens && inputTokens === inferredPrompt));
  if (includesCache && inputTotal !== undefined) {
    cacheRead = Math.min(cacheRead, inputTotal);
    cacheWrite = Math.min(cacheWrite, inputTotal - cacheRead);
  }
  return {
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    input_tokens: inputTotal === undefined
      ? Math.max(0, (relay?.miss ?? 0) - cacheWrite)
      : inputTotal - (includesCache ? cacheRead + cacheWrite : 0),
    output_tokens: outputTokens ?? 0,
  };
}
