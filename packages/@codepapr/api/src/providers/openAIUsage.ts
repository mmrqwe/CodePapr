import { readTokenCount } from '../response/tokenCount';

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
  input_tokens_details?: OpenAICacheDetails;
  prompt_tokens_details?: OpenAICacheDetails;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

function nestedCacheWrites(details?: OpenAICacheDetails): number {
  const breakdown = details?.cache_write_tokens_details;
  const ttlTotal = (readTokenCount(breakdown?.ttl_30m_tokens) ?? 0) +
    (readTokenCount(breakdown?.ttl_12h_tokens) ?? 0);
  return readTokenCount(details?.cache_write_tokens) ?? readTokenCount(ttlTotal) ?? 0;
}

/** Normalize to three disjoint input buckets consumed by CacheValidator. */
export function normalizeOpenAICompatibleUsage(usage?: OpenAICompatibleUsage) {
  const inputDetails = usage?.input_tokens_details;
  const promptDetails = usage?.prompt_tokens_details;
  const nestedRead = readTokenCount(inputDetails?.cached_tokens) || readTokenCount(promptDetails?.cached_tokens) || 0;
  const nestedWrite = nestedCacheWrites(inputDetails) || nestedCacheWrites(promptDetails);
  let cacheRead = nestedRead || readTokenCount(usage?.cache_read_input_tokens) || 0;
  let cacheWrite = nestedWrite || readTokenCount(usage?.cache_creation_input_tokens) || 0;

  // OpenAI includes nested cache buckets in input/prompt_tokens. Some relays
  // send separate Claude-style buckets with already-uncached input_tokens,
  // and may also include empty nested details.
  const inputTokens = readTokenCount(usage?.input_tokens);
  const inputTotal = inputTokens ?? readTokenCount(usage?.prompt_tokens);
  const includesCache = inputTokens === undefined || nestedRead > 0 || nestedWrite > 0;
  if (includesCache && inputTotal !== undefined) {
    cacheRead = Math.min(cacheRead, inputTotal);
    cacheWrite = Math.min(cacheWrite, inputTotal - cacheRead);
  }
  return {
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    input_tokens: inputTotal === undefined ? 0 : inputTotal - (includesCache ? cacheRead + cacheWrite : 0),
    output_tokens: readTokenCount(usage?.output_tokens) ?? readTokenCount(usage?.completion_tokens) ?? 0,
  };
}
