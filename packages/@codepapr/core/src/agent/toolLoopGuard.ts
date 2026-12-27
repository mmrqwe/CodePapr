import { sha256 } from '@codepapr/common';
import type { IToolCall } from '@codepapr/types';
import { Serializer } from '../cache/Serializer';
import { tryOutputStep } from '../tool/toolOutputWork';

// Detect repeated batches, including A/B/A/B and longer cycles. Never retain
// page bodies, use generated call IDs, or count fresh results as a repeat.
const MAX_PERIOD = 4;
const REPETITIONS = 3;

/** Large responses should not require another JSON encoding or a long synchronous
 * hash on the UI thread. Older runtimes use the same digest as the log. */
async function outputDigest(content: string, signal: AbortSignal): Promise<string | undefined> {
  const bytes = new TextEncoder().encode(content);
  const hash = await tryOutputStep(() => globalThis.crypto.subtle.digest('SHA-256', bytes), signal);
  if (signal.aborted) return;
  if (!hash) return sha256(bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

export class ToolLoopGuard {
  private history: string[] = [];
  private batch: string[] = [];

  async record(call: IToolCall, content: string, success: boolean, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    // Changing a fetch size without changing the returned page is not progress.
    const args = call.name === 'webfetch' && call.arguments.url
      ? call.arguments.url : call.arguments;
    if (content.length <= 64 * 1024) {
      this.batch.push(sha256(Serializer.stringify([call.name, args, success, content])));
      return;
    }
    const identity = sha256(Serializer.stringify([call.name, args, success]));
    const digest = await outputDigest(content, signal);
    if (digest) this.batch.push(identity + digest);
  }

  endRound(): boolean {
    this.history.push(this.batch.sort().join(','));
    this.batch = [];
    if (this.history.length > MAX_PERIOD * REPETITIONS) this.history.shift();
    for (let period = 1; period * REPETITIONS <= this.history.length; period++) {
      const tail = this.history.slice(-period * REPETITIONS);
      if (tail.every((entry, i) => entry === tail[i % period])) return true;
    }
    return false;
  }
}
