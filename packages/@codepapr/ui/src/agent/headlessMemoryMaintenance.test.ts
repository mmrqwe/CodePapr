import { expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../store/internals/defaults';
import * as memoryCurator from '../utils/memoryCuratorRunner';
import type { HarnessMemoryOperation, HarnessMemoryReply } from './agentWorkerProtocol';
import { createHeadlessMemoryMaintenance } from './headlessMemoryMaintenance';

it.each([
  { secondWriteConflicts: false, result: 'updated' },
  { secondWriteConflicts: true, result: 'rejected' },
])('recurates once against fresh memory after a conflict ($result)', async ({ secondWriteConflicts, result }) => {
  const oldMemory = '# Memory\n- Original note\n';
  const editedMemory = '# Memory\n- Manual edit\n';
  const oldRevision = 'a'.repeat(64);
  const editedRevision = 'b'.repeat(64);
  const proposedNote = '- Explicit new preference';
  const curator = vi.spyOn(memoryCurator, 'runMemoryCurator').mockImplementation(async (params) => {
    const content = `${params.currentMd}${proposedNote}`;
    const write = await params.writeMemory!(params.workspacePath, content, {
      expectedContent: params.currentMd,
      expectedRevision: params.currentRevision,
      origin: 'memory-curator',
      writeDeadlineMs: params.writeDeadlineMs,
    });
    return write.ok ? { kind: 'updated', content } : { kind: 'rejected', reasons: write.reasons };
  });
  const operations: HarnessMemoryOperation[] = [];
  let firstConflict = false;
  const maintenance = createHeadlessMemoryMaintenance((frame) => {
    if (frame.type !== 'harness-memory-request') return;
    operations.push(frame.operation);
    let reply: HarnessMemoryReply;
    if (frame.operation.kind === 'read') {
      reply = firstConflict
        ? { ok: true, content: editedMemory, revision: editedRevision }
        : { ok: true, content: oldMemory, revision: oldRevision };
    } else {
      reply = !firstConflict || secondWriteConflicts
        ? { ok: false, reason: 'conflict' }
        : { ok: true };
      firstConflict = true;
    }
    maintenance.respond({
      type: 'harness/memory-response',
      requestId: frame.requestId,
      operationId: frame.operationId,
      reply,
    });
  });
  const refresh = vi.fn();
  try {
    await expect(maintenance.run({
      requestId: 'turn-1',
      workspacePath: '/workspace',
      settings: DEFAULT_SETTINGS,
      material: 'Please remember the new preference.',
      refresh,
    })).resolves.toBe(result);
    expect(operations.map((operation) => operation.kind)).toEqual(['read', 'write', 'read', 'write']);
    expect(operations[1]).toMatchObject({ expectedContent: oldMemory, expectedRevision: oldRevision });
    expect(operations[3]).toMatchObject({
      expectedContent: editedMemory,
      expectedRevision: editedRevision,
      content: `${editedMemory}${proposedNote}\n`,
    });
    expect(curator.mock.calls.map(([params]) => params.material)).toEqual([
      'Please remember the new preference.',
      'Please remember the new preference.',
    ]);
    expect(curator.mock.calls[1]![0].writeDeadlineMs).toBe(curator.mock.calls[0]![0].writeDeadlineMs);
    expect(refresh.mock.lastCall).toEqual([secondWriteConflicts ? editedMemory : `${editedMemory}${proposedNote}`]);
  } finally {
    curator.mockRestore();
  }
});
