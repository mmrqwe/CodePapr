import { loadMemorySectionForPrompt } from '../../utils/memoryFile';

interface Snapshot {
  sequence: number;
  content: string | undefined;
}

let snapshots = new Map<string, Snapshot>();
let sequence = 0;

export function resetSessionProjectMemory(): void {
  snapshots = new Map();
}

/** Keep the most recent complete read within the current workspace lifetime. */
export function createSessionProjectMemoryReader(
  workspacePath: string,
  sessionId: string,
  initialMemory?: string,
): () => Promise<string | undefined> {
  return createProjectMemoryReader(workspacePath, [sessionId], initialMemory);
}

export function createAppProjectMemoryReader(workspacePath: string, appId: string): () => Promise<string | undefined> {
  return createProjectMemoryReader(workspacePath, ['app', appId]);
}

function createProjectMemoryReader(
  workspacePath: string,
  scope: readonly string[],
  initialMemory?: string,
): () => Promise<string | undefined> {
  const cache = snapshots;
  const key = JSON.stringify([workspacePath, ...scope]);
  return async () => {
    if (!workspacePath.trim() || scope.some((part) => !part) || cache !== snapshots) return undefined;
    const readSequence = ++sequence;
    try {
      const content = (await loadMemorySectionForPrompt(workspacePath)) ?? undefined;
      if (cache !== snapshots) return undefined;
      if ((cache.get(key)?.sequence ?? 0) < readSequence) {
        cache.set(key, { sequence: readSequence, content });
      }
    } catch {
      // A failed read does not replace a previously verified result.
    }
    if (cache !== snapshots) return undefined;
    const previous = cache.get(key);
    return previous ? previous.content : initialMemory;
  };
}
