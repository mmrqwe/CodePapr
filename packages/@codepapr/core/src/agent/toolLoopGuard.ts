import { sha256 } from '@codepapr/common';
import type { IToolCall } from '@codepapr/types';
import { Serializer } from '../cache/Serializer';

// Detect repeated batches, including A/B/A/B and longer cycles. Never retain
// page bodies, use generated call IDs, or count fresh results as a repeat.
const MAX_PERIOD = 4;
const REPETITIONS = 3;

export class ToolLoopGuard {
  private history: string[] = [];
  private batch: string[] = [];

  record(call: IToolCall, content: string, success: boolean): void {
    // Changing a fetch size without changing the returned page is not progress.
    const args = call.name === 'webfetch' && call.arguments.url
      ? call.arguments.url : call.arguments;
    this.batch.push(sha256(Serializer.stringify([call.name, args, success, content])));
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
