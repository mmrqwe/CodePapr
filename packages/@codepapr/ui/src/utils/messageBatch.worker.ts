import { createBatchEncoder, digestCanonical } from './messageBatchEncoding';

export type BatchRequest = { id: number; json: string; save: boolean };
export type BatchReply = { id: number; hash: string; canonical?: string };

const encode = createBatchEncoder();

// Parse a captured JSON string so late updates to tool objects cannot affect
// the hash or the exact string written to the database.
self.onmessage = async ({ data }: MessageEvent<BatchRequest>) => {
  const { id, json, save } = data;
  try {
    const canonical = encode(json);
    const hash = await digestCanonical(canonical);
    self.postMessage({ id, hash, canonical: save ? canonical : undefined } satisfies BatchReply);
  } catch {
    self.postMessage({ id, hash: '' } satisfies BatchReply);
  }
};
