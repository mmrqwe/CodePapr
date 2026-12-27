import { invoke } from '@tauri-apps/api/core';
import { resolveToolIpcTimeoutMs } from '../agent/toolIpcTimeouts';
import type { ListFilesResult, ReadFileResult } from '../tools/workspaceToolHelpers';

interface CommandResult {
  command: string;
  args: string[];
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

const RESULT_TYPES = { list_files: 'listFiles', read_file: 'readFile', run_command: 'runCommand' };
type TaskType = keyof typeof RESULT_TYPES;
interface TaskParams {
  workspacePath: string;
  relativePath?: string;
  maxDepth?: number;
  maxBytes?: number;
  command?: string;
  args?: string[];
  timeoutSeconds?: number;
}

interface PollResult {
  done: boolean;
  result: { type: string; id: number; result: unknown } | null;
}

function unwrap<T>(result: unknown): T {
  if (result && typeof result === 'object') {
    if ('Err' in result) throw new Error(String(result.Err));
    if ('Ok' in result) return result.Ok as T;
    // Earlier bridges returned the inner value or { error } directly.
    if ('error' in result) throw new Error(String(result.error));
    return result as T;
  }
  throw new Error(typeof result === 'string' ? result : 'Invalid task result');
}

const cancelTask = (taskId: number) => {
  void invoke('cancel_workspace_task', { taskId }).catch(() => undefined);
};

async function enqueueAndWait<T>(taskType: TaskType, params: TaskParams, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const budget = taskType === 'run_command'
    ? resolveToolIpcTimeoutMs('bash', { timeoutSeconds: params.timeoutSeconds }, 8_000)
    : 8_000;
  let taskId: number | undefined;
  let closed = false;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  const interrupted = new Promise<never>((_, reject) => {
    const stop = (reason: unknown) => {
      closed = true;
      reject(reason);
    };
    abort = () => stop(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    deadline = setTimeout(() => stop(new Error(`Task ${taskType} timed out`)), budget);
  });

  const run = async () => {
    let id: number;
    try {
      id = await invoke<number>('enqueue_workspace_task', { taskType, ...params });
    } catch (error) {
      // Only retry read-only calls when an older host explicitly lacks the
      // queue. A lost response can mean the command is already running.
      if (!closed && /command enqueue_workspace_task not found|unknown JSON-RPC method: task\/enqueue/i.test(String(error))) {
        if (taskType === 'list_files') return invoke<T>('list_workspace_files', { ...params });
        if (taskType === 'read_file') return invoke<T>('read_text_file', { ...params });
      }
      throw error;
    }
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('Invalid task id');
    if (closed) {
      cancelTask(id);
      throw new Error('Task expired before enqueue completed');
    }
    taskId = id;
    while (!closed) {
      const poll = await invoke<PollResult>('poll_workspace_task', { taskId });
      if (poll?.done) {
        if (poll.result?.id !== id || poll.result.type !== RESULT_TYPES[taskType]) {
          throw new Error('Mismatched workspace task result');
        }
        taskId = undefined;
        return unwrap<T>(poll.result.result);
      }
      if (!closed) await new Promise<void>((resolve) => { pollTimer = setTimeout(resolve, 80); });
    }
    throw new Error('Task no longer active');
  };

  try {
    return await Promise.race([run(), interrupted]);
  } finally {
    closed = true;
    clearTimeout(deadline);
    clearTimeout(pollTimer);
    if (abort) signal?.removeEventListener('abort', abort);
    if (taskId !== undefined) cancelTask(taskId);
  }
}

export async function enqueueListFiles(
  workspacePath: string,
  maxDepth: number,
  signal?: AbortSignal,
): Promise<ListFilesResult> {
  return enqueueAndWait<ListFilesResult>('list_files', { workspacePath, maxDepth }, signal);
}

export async function enqueueReadFile(
  workspacePath: string,
  relativePath: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<ReadFileResult> {
  return enqueueAndWait<ReadFileResult>('read_file', { workspacePath, relativePath, maxBytes }, signal);
}

export async function enqueueRunCommand(
  workspacePath: string,
  command: string,
  args: string[],
  timeoutSeconds: number,
  signal?: AbortSignal,
): Promise<CommandResult> {
  return enqueueAndWait<CommandResult>('run_command', { workspacePath, command, args, timeoutSeconds }, signal);
}
