import type { IToolCall, QuestionData } from '@codepapr/types';
import { PARALLEL_SAFE_TOOL_NAMES } from './agentConfig';
import { prioritizeTodoProgress } from './todoList';

/** Preserve the IPC concurrency cap and the barrier between adjacent chunks. */
export const PARALLEL_TOOL_CHUNK_SIZE = 8;

export interface ToolCallRecord {
  call: IToolCall;
  result: unknown;
  success: boolean;
  errorMessage?: string;
  toolDurationMs?: number;
  skipped?: true;
}

interface ToolBatch {
  calls: readonly IToolCall[];
  controller: AbortController;
  start: (call: IToolCall) => void;
  execute: (call: IToolCall) => Promise<ToolCallRecord>;
  commit: (record: ToolCallRecord) => Promise<void>;
}

function parallel(call: IToolCall) {
  return PARALLEL_SAFE_TOOL_NAMES.has(call.name) && !call.arguments._parseError;
}

function questionFrom(result: unknown): QuestionData | undefined {
  if (!result || typeof result !== 'object' || !('__question' in result) || result.__question !== true) return;
  const q = result as Record<string, unknown>;
  return {
    question: (q.question as string) || '',
    header: (q.header as string) || '',
    options: Array.isArray(q.options) ? q.options as QuestionData['options'] : undefined,
    multiple: q.multiple === true,
  };
}

/** Execute by policy, but publish each complete prefix in model order. Only
 * checklist calls moved ahead of prior work need to wait in the buffer. */
export async function runToolBatch({ calls, controller, start, execute, commit }: ToolBatch) {
  const order = prioritizeTodoProgress(calls);
  const ready = new Map<IToolCall, ToolCallRecord>();
  let next = 0;
  let question: QuestionData | undefined;
  const complete = async (record: ToolCallRecord) => {
    ready.set(record.call, record);
    while (next < calls.length) {
      const item = ready.get(calls[next]);
      if (!item) break;
      ready.delete(item.call);
      await commit(item);
      next++;
    }
  };

  const { signal } = controller;
  let cursor = 0;
  while (cursor < order.length && !signal.aborted && !question) {
    const head = order[cursor];
    if (!parallel(head)) {
      start(head);
      if (signal.aborted) break;
      const record = await execute(head);
      question = questionFrom(record.result);
      await complete(record);
      cursor++;
      continue;
    }

    let end = cursor;
    while (end < order.length && parallel(order[end])) start(order[end++]);
    while (cursor < end && !signal.aborted) {
      const stop = Math.min(end, cursor + PARALLEL_TOOL_CHUNK_SIZE);
      const jobs = order.slice(cursor, stop).map(execute);
      const settled = Promise.allSettled(jobs);
      try {
        // All jobs are already running. A slow later job cannot delay an
        // earlier result, and an early later result cannot overtake it.
        for (const job of jobs) await complete(await job);
      } catch (error) {
        controller.abort();
        await settled;
        throw error;
      }
      cursor = stop;
    }
  }

  // Cancellation/questions still owe a result for each assistant tool ID.
  const reason = question ? '该工具调用被跳过：会话已进入提问流程' : '该工具调用未执行：会话已取消';
  for (; next < calls.length; next++) {
    const call = calls[next];
    await commit(ready.get(call) ?? {
      call, result: { error: reason }, success: false, errorMessage: reason, skipped: true,
    });
  }
  return question;
}
