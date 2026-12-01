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
  return details?.cache_write_tokens ??
    (breakdown?.ttl_30m_tokens ?? 0) + (breakdown?.ttl_12h_tokens ?? 0);
}

/** Normalize to three disjoint input buckets consumed by CacheValidator. */
export function normalizeOpenAICompatibleUsage(usage?: OpenAICompatibleUsage) {
  const inputDetails = usage?.input_tokens_details;
  const promptDetails = usage?.prompt_tokens_details;
  const nestedRead = inputDetails?.cached_tokens || promptDetails?.cached_tokens || 0;
  const nestedWrite = nestedCacheWrites(inputDetails) || nestedCacheWrites(promptDetails);
  const cacheRead = nestedRead || usage?.cache_read_input_tokens || 0;
  const cacheWrite = nestedWrite || usage?.cache_creation_input_tokens || 0;

  // OpenAI includes nested cache buckets in input/prompt_tokens. Some relays
  // send separate Claude-style buckets with already-uncached input_tokens,
  // and may also include empty nested details.
  const input = usage?.input_tokens ?? usage?.prompt_tokens ?? 0;
  const includesCache = usage?.input_tokens === undefined || nestedRead > 0 || nestedWrite > 0;
  return {
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    input_tokens: Math.max(0, input - (includesCache ? cacheRead + cacheWrite : 0)),
    output_tokens: usage?.output_tokens ?? usage?.completion_tokens ?? 0,
  };
}
