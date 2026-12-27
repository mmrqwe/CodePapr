import { describe, expect, it } from 'vitest';
import { sha256 } from '@codepapr/common';
import { MAX_RESTORE_UNDOS } from './defaults';
import { readRestoreHistory, RestoreHistoryBaseline, type RestoreSource } from './restoreHistory';
import type { PendingRestoreUndo } from './types';

const original = 'C:\\项目 A\\old';
const moved = 'D:\\工作区 B\\new';
const ids = new Set(['one']);
const entry: PendingRestoreUndo = {
  workspacePath: original, sessionId: 'one', backupSha: null, filesRestored: false,
  truncatedMessages: [{ id: 'm', content: '恢复文本', role: 'user', timestamp: 1 }],
  removedCheckpoints: {},
};
const local = { ...entry, workspacePath: moved };

function load(items: unknown[], path = moved, legacyRoot?: string) {
  const source: RestoreSource = { legacyRoot, unbound: [] };
  const active = readRestoreHistory(items, path, ids, source);
  const raw = JSON.stringify(items);
  return { active, source, raw, saved: new RestoreHistoryBaseline(active, raw, source) };
}

describe('project-local undo history', () => {
  it('only rebinds records from the current database and keeps the original revision', () => {
    const stored = { ...entry, scope: 'project' };
    const recovery = { ...stored, interrupted: true, filesRestored: true, sessionId: null,
      backupSha: '1'.repeat(40), truncatedMessages: [] };
    const { active, saved, raw } = load([stored, recovery, { ...stored, sessionId: 'missing' }]);
    expect(active.map(e => e.workspacePath)).toEqual([moved, moved]);
    expect(active[1].backupSha).toBe(recovery.backupSha);
    expect(readRestoreHistory([stored], moved, ids)).toEqual([]);
    expect(saved.prepare(active, undefined, moved)).toBeNull();
    expect(saved.prepare([], undefined, moved)?.update.expectedRevision).toBe(sha256(raw));
    expect(() => saved.prepare([entry], undefined, moved)).toThrow('restore-history-conflict');
  });

  it('migrates a proved legacy root but never hydrates attachments outside this project', () => {
    const images = [
      { path: original + '\\.CodePapr\\chat-images\\a.png', data: '', mediaType: 'image/png' },
      { path: 'C:\\other\\.CodePapr\\chat-images\\b.png', data: '', mediaType: 'image/png' },
    ];
    const old = { ...entry, truncatedMessages: [{ ...entry.truncatedMessages[0], images }] };
    const { active, saved } = load([old], moved, original);
    expect(active[0]?.workspacePath).toBe(moved);
    expect(active[0].truncatedMessages[0].images?.map(i => i.path)).toEqual(['.CodePapr/chat-images/a.png']);
    const update = saved.prepare(active, undefined, moved)!;
    expect(JSON.parse(update.update.value)[0]).toMatchObject({ scope: 'project', workspacePath: moved });
    update.commit();
    expect(saved.prepare(active, undefined, moved)).toBeNull();
    expect(load([old], moved, '../../..').active).toEqual([]);
  });

  it('keeps unbound records separate, respects deletion and never displaces current entries', () => {
    const foreign = Array.from({ length: MAX_RESTORE_UNDOS + 1 }, (_, n) => ({ ...entry, workspacePath: '/other/' + n }));
    const { active, saved } = load(foreign);
    expect(active).toEqual([]);
    const own = Array.from({ length: MAX_RESTORE_UNDOS }, () => local);
    const update = saved.prepare(own, undefined, moved)!;
    const stored = JSON.parse(update.update.value);
    expect(stored).toHaveLength(MAX_RESTORE_UNDOS * 2);
    expect(stored[0].workspacePath).toBe('/other/1');
    expect(stored[0].scope).toBeUndefined();
    expect(load(stored).active).toHaveLength(MAX_RESTORE_UNDOS);
    update.commit();
    saved.commitDeletion('one', 'next');
    expect(saved.prepare([], 'one', moved)?.update.value).toBe('[]');
  });

  it('recognizes Windows spelling changes while keeping POSIX projects distinct', () => {
    expect(load([entry], 'c:/项目 A/old/').active[0]?.workspacePath).toBe('c:/项目 A/old/');
    expect(load([entry], 'c:/项目 A/OLD/').active).toEqual([]);
    expect(load([{ ...entry, workspacePath: '//wsl$/Ubuntu/home/A' }], '//wsl$/Ubuntu/home/a').active).toEqual([]);
    expect(load([{ ...entry, workspacePath: '/data/a\\b' }], '/data/a/b').active).toEqual([]);
    expect(load([{ ...entry, workspacePath: '/data/Alpha' }], '/data/alpha').active).toEqual([]);
  });
});
