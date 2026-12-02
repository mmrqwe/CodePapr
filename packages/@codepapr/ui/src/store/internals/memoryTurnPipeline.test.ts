import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256 } from '@codepapr/common';

const { runMemoryCuratorMock, readMemoryMdMock, getMemoryMdPressureMock, invokeMock } = vi.hoisted(() => ({
  runMemoryCuratorMock: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ kind: 'nochange' })),
  readMemoryMdMock: vi.fn(async (): Promise<string | null> => '# 记忆\n- 条目\n'),
  getMemoryMdPressureMock: vi.fn(() => ({ tokens: 0, lines: 0, overPressure: false })),
  invokeMock: vi.fn(async (_command: string, _args: Record<string, unknown>): Promise<unknown> => null),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));

vi.mock('../../utils/memoryCuratorRunner', () => ({
  runMemoryCurator: runMemoryCuratorMock,
}));

vi.mock('../../utils/memoryFile', () => ({
  readMemoryMdSnapshot: async () => {
    const content = await readMemoryMdMock();
    return { content, revision: sha256(JSON.stringify(content)) };
  },
  getMemoryMdPressure: getMemoryMdPressureMock,
}));

import {
  clearCuratorOutcomes,
  getLastCuratorOutcome,
  runDeliveryCuratorForTurn,
  runPreCompactCurator,
  scheduleDeliveryCuratorForTurn,
} from './memoryTurnPipeline';
import type { CompactionSettings, UIMessage } from './types';

const settings = { lang: 'zh-CN', model: 'm' } as unknown as CompactionSettings;

function userMsg(id: string, content: string): UIMessage {
  return { id, role: 'user', content, timestamp: 1, projectMemoryScope: 'project' };
}

function assistantMsg(id: string, content: string, command?: string): UIMessage {
  return {
    id,
    role: 'assistant',
    content,
    timestamp: 2,
    toolInvocations: command
      ? [{ id: `c${id}`, name: 'bash', arguments: { command }, status: 'success' as const }]
      : undefined,
  } as unknown as UIMessage;
}

function foldedTurn(question = 'q', answer = 'a'): UIMessage[] {
  return [userMsg('u1', question), assistantMsg('a1', answer)];
}

beforeEach(() => {
  runMemoryCuratorMock.mockReset();
  runMemoryCuratorMock.mockResolvedValue({ kind: 'nochange' });
  readMemoryMdMock.mockReset();
  readMemoryMdMock.mockResolvedValue('# 记忆\n- 条目\n');
  getMemoryMdPressureMock.mockReset();
  getMemoryMdPressureMock.mockReturnValue({ tokens: 0, lines: 0, overPressure: false });
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(null);
  clearCuratorOutcomes();
});

it.each(['turn', 'compact'] as const)('retries a failed %s from archived source IDs after a restart', async (trigger) => {
  const workspacePath = '/retry-after-restart';
  const source = foldedTurn('記住專案約定：部署使用 4300 埠。', '已確認專案部署埠。');
  const complete = { kind: 'complete', ids: ['a'.repeat(64)] };
  let persisted = false;
  invokeMock.mockImplementation(async (command, args) => {
    if (command !== 'project_memory_retry' || args.workspacePath !== workspacePath) return null;
    const request = args.request as { kind: string };
    if (request.kind === 'defer') persisted = true;
    if (request.kind === 'complete') persisted = false;
    return request.kind === 'load' && persisted ? [{ id: complete.ids[0], trigger, messages: source }] : [];
  });
  runMemoryCuratorMock.mockResolvedValueOnce({ kind: 'failed', message: 'Temporary provider failure' });
  if (trigger === 'turn') {
    await runDeliveryCuratorForTurn({ workspacePath, sessionId: 'original', settings, turnMessages: source });
  } else {
    await runPreCompactCurator({ workspacePath, sessionId: 'original', settings, foldedMessages: source });
  }
  expect(invokeMock).toHaveBeenCalledWith('project_memory_retry', {
    workspacePath, request: { kind: 'defer', source: {
      sessionId: 'original', startMessageId: 'u1', endMessageId: 'a1', trigger,
    } },
  });

  clearCuratorOutcomes();
  const routine = { sessionId: 'new-session', settings, turnMessages: [userMsg('next', '查看按鈕')] };
  await runDeliveryCuratorForTurn({ ...routine, workspacePath: '/another-project' });
  expect(runMemoryCuratorMock).toHaveBeenCalledTimes(1);
  await runDeliveryCuratorForTurn({ ...routine, workspacePath });
  expect(runMemoryCuratorMock).toHaveBeenLastCalledWith(expect.objectContaining({
    material: expect.stringContaining('部署使用 4300 埠'),
  }));
  expect(invokeMock).toHaveBeenCalledWith('project_memory_retry', { workspacePath, request: complete });
  await runDeliveryCuratorForTurn({ ...routine, workspacePath });
  expect(runMemoryCuratorMock).toHaveBeenCalledTimes(2);
});

describe('交付卡点（多信号门）', () => {
  it('does not read or curate a roleplay turn, even at the pressure limit', async () => {
    getMemoryMdPressureMock.mockReturnValue({ tokens: 3900, lines: 110, overPressure: true });
    await runDeliveryCuratorForTurn({
      workspacePath: '/roleplay', settings,
      turnMessages: [
        { ...userMsg('story', 'Remember that the moon is amber'), projectMemoryScope: 'roleplay' },
        assistantMsg('reply', 'Memory candidate: the moon is amber'),
      ],
    });
    expect(readMemoryMdMock).not.toHaveBeenCalled();
    expect(runMemoryCuratorMock).not.toHaveBeenCalled();
  });

  it('无信号、无验证命令 → 不调 curator', async () => {
    await runDeliveryCuratorForTurn({
      workspacePath: '/ws',
      turnMessages: [userMsg('u1', '改一下按钮颜色'), assistantMsg('a1', '好了')],
      settings,
    });
    expect(runMemoryCuratorMock).not.toHaveBeenCalled();
    expect(getLastCuratorOutcome('/ws')).toBeUndefined();
  });

  it('普通模态词「必须」不触发（日常任务指令不再每回合误触）', async () => {
    await runDeliveryCuratorForTurn({
      workspacePath: '/ws-must',
      turnMessages: [userMsg('u1', '这个必须修复'), assistantMsg('a1', '好了')],
      settings,
    });
    expect(runMemoryCuratorMock).not.toHaveBeenCalled();
  });

  it('线索词命中 → 调 curator，素材含用户原话与最终答复', async () => {
    await runDeliveryCuratorForTurn({
      workspacePath: '/ws',
      turnMessages: [userMsg('u1', '以后都必须用 pnpm'), assistantMsg('a1', '明白，已记录')],
      settings,
    });
    expect(runMemoryCuratorMock).toHaveBeenCalledTimes(1);
    const call = runMemoryCuratorMock.mock.calls[0]![0] as {
      material: string;
      currentMd: string | null;
      currentRevision: string;
    };
    expect(call.material).toContain('以后都必须用 pnpm');
    expect(call.material).toContain('明白，已记录');
    expect(call.currentMd).toContain('记忆');
    expect(call.currentRevision).toBe(sha256(JSON.stringify(call.currentMd)));
    expect(getLastCuratorOutcome('/ws')).toMatchObject({ kind: 'nochange', trigger: 'turn' });
  });

  it('验证成功的测试命令 → 调 curator（无需线索词）', async () => {
    await runDeliveryCuratorForTurn({
      workspacePath: '/ws',
      turnMessages: [userMsg('u1', '跑一下'), assistantMsg('a1', '全绿', 'pnpm test')],
      settings,
    });
    expect(runMemoryCuratorMock).toHaveBeenCalledTimes(1);
  });

  it('Agent「记忆候选」提议 → 调 curator（无需用户线索词）', async () => {
    await runDeliveryCuratorForTurn({
      workspacePath: '/ws',
      turnMessages: [
        userMsg('u1', '把 CI 理顺'),
        assistantMsg('a1', '完成。\n记忆候选：CI 统一 node 22'),
      ],
      settings,
    });
    expect(runMemoryCuratorMock).toHaveBeenCalledTimes(1);
  });

  it('Ask 模式 → 永不触发交付 curator（压缩前卡点兜底）', async () => {
    await runDeliveryCuratorForTurn({
      workspacePath: '/ws-ask',
      turnMessages: [userMsg('u1', '记住这个约束'), assistantMsg('a1', '好的')],
      settings,
      workMode: 'ask',
    });
    expect(runMemoryCuratorMock).not.toHaveBeenCalled();
    scheduleDeliveryCuratorForTurn({
      workspacePath: '/ws-ask',
      turnMessages: [userMsg('u1', '记住这个约束'), assistantMsg('a1', '好的')],
      settings,
      workMode: 'ask',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runMemoryCuratorMock).not.toHaveBeenCalled();
  });

  it('curator 抛错 → 不上抛，记录 failed', async () => {
    runMemoryCuratorMock.mockRejectedValue(new Error('provider 500'));
    await runDeliveryCuratorForTurn({
      workspacePath: '/ws',
      turnMessages: [userMsg('u1', '不要再用 npm'), assistantMsg('a1', '好')],
      settings,
    });
    expect(getLastCuratorOutcome('/ws')).toMatchObject({ kind: 'failed', trigger: 'turn' });
  });

  it('读取故障不调用整理器，同项目恢复后补上待处理的显式记忆', async () => {
    readMemoryMdMock.mockRejectedValueOnce(new Error('disk unavailable'));
    await runDeliveryCuratorForTurn({
      workspacePath: '/ws-read-fault',
      turnMessages: [userMsg('u1', '记住：线上端口是 5432'), assistantMsg('a1', '收到')],
      settings,
    });
    expect(runMemoryCuratorMock).not.toHaveBeenCalled();
    expect(getLastCuratorOutcome('/ws-read-fault')).toMatchObject({ kind: 'failed', reasons: ['disk unavailable'] });

    const routine = [userMsg('u2', '看看按钮'), assistantMsg('a2', '好了')];
    await runDeliveryCuratorForTurn({ workspacePath: '/other', turnMessages: routine, settings });
    expect(runMemoryCuratorMock).not.toHaveBeenCalled();

    await runDeliveryCuratorForTurn({ workspacePath: '/ws-read-fault', turnMessages: routine, settings });
    expect(runMemoryCuratorMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      currentMd: '# 记忆\n- 条目\n',
      material: expect.stringContaining('线上端口是 5432'),
    }));
    await runDeliveryCuratorForTurn({ workspacePath: '/ws-read-fault', turnMessages: routine, settings });
    expect(runMemoryCuratorMock).toHaveBeenCalledTimes(1);
  });

  it('retains explicit material across a read failure and a subsequent temporary model failure', async () => {
    vi.useFakeTimers();
    try {
      const workspacePath = '/retry-explicit';
      const routine = { workspacePath, turnMessages: [userMsg('u2', '看看按钮')], settings };
      readMemoryMdMock.mockRejectedValueOnce(new Error('disk unavailable'));
      runMemoryCuratorMock.mockResolvedValueOnce({ kind: 'failed', message: 'provider 503' });

      await runDeliveryCuratorForTurn({ ...routine, turnMessages: [userMsg('u1', '记住：线上端口是 5432')] });
      await runDeliveryCuratorForTurn(routine);
      await runDeliveryCuratorForTurn(routine);
      await runDeliveryCuratorForTurn({ ...routine, workspacePath: '/other-project' });
      expect(runMemoryCuratorMock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(30_001);
      await runDeliveryCuratorForTurn(routine);
      await runDeliveryCuratorForTurn(routine);
      expect(runMemoryCuratorMock).toHaveBeenCalledTimes(2);
      expect(runMemoryCuratorMock.mock.calls[1]?.[0]).toMatchObject({
        workspacePath,
        material: expect.stringContaining('线上端口是 5432'),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads fresh memory and retries captured intent immediately after a CAS conflict', async () => {
    const workspacePath = '/retry-cas';
    const routine = { workspacePath, turnMessages: [userMsg('u2', '看看按钮')], settings };
    runMemoryCuratorMock.mockResolvedValueOnce({ kind: 'rejected', reasons: ['concurrent-change'] });
    await runDeliveryCuratorForTurn({ ...routine, turnMessages: [userMsg('u1', '记住：测试用 pnpm')] });
    await runDeliveryCuratorForTurn(routine);
    expect(runMemoryCuratorMock).toHaveBeenCalledTimes(1);

    const currentMd = '# 新记忆\n- 用户手动保存的条目\n';
    readMemoryMdMock.mockResolvedValue(currentMd);
    await runDeliveryCuratorForTurn(routine);
    expect(runMemoryCuratorMock.mock.calls[1]?.[0]).toMatchObject({
      currentMd,
      material: expect.stringContaining('测试用 pnpm'),
    });
  });

  it('审计日志读取失败时不覆盖旧日志，恢复后保留旧记录', async () => {
    const path = '/ws-log-fault';
    const prior = '{"kind":"updated"}';
    let attempts = 0;
    const writes: string[] = [];
    invokeMock.mockImplementation(async (command, args) => {
      if (args.workspacePath !== path) return null;
      if (command === 'read_memory_file' && args.auditLog === true) {
        if (++attempts === 1) throw new Error('audit unavailable');
        return `${prior}\n`;
      }
      if (command === 'write_text_file') writes.push(String(args.content));
      return null;
    });
    const turn = { workspacePath: path, turnMessages: [userMsg('u1', '记住：统一用 pnpm')], settings };
    await runDeliveryCuratorForTurn(turn);
    await vi.waitFor(() => expect(attempts).toBe(1));
    expect(writes).toHaveLength(0);
    await runDeliveryCuratorForTurn(turn);
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]?.split('\n').filter(Boolean)).toEqual([prior, expect.stringContaining('"kind":"nochange"')]);
  });

  it('scheduleDeliveryCuratorForTurn：fire-and-forget 不抛', async () => {
    runMemoryCuratorMock.mockRejectedValue(new Error('boom'));
    expect(() =>
      scheduleDeliveryCuratorForTurn({
        workspacePath: '/ws',
        turnMessages: [userMsg('u1', '不要再用 npm'), assistantMsg('a1', '好')],
        settings,
      })
    ).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getLastCuratorOutcome('/ws')).toMatchObject({ kind: 'failed' });
  });
});

describe('预算压力整理（ADR-017：无信号也整理）', () => {
  const bigMd = '# 大记忆\n- 条目\n';

  it('无信号但文件达压力线 → consolidate 模式兜底触发', async () => {
    readMemoryMdMock.mockResolvedValue(bigMd);
    getMemoryMdPressureMock.mockReturnValue({ tokens: 3900, lines: 110, overPressure: true });
    await runDeliveryCuratorForTurn({
      workspacePath: '/ws-press',
      turnMessages: [userMsg('u1', '改一下按钮颜色'), assistantMsg('a1', '好了')],
      settings,
    });
    expect(runMemoryCuratorMock).toHaveBeenCalledTimes(1);
    const call = runMemoryCuratorMock.mock.calls[0]![0] as { mode?: string; currentMd?: string };
    expect(call.mode).toBe('consolidate');
    expect(call.currentMd).toBe(bigMd);
    expect(getLastCuratorOutcome('/ws-press')).toMatchObject({
      kind: 'nochange',
      trigger: 'turn',
      mode: 'consolidate',
    });
  });

  it('信号命中且超预算 → 同样切 consolidate（新事实合并 + 压缩一把过）', async () => {
    readMemoryMdMock.mockResolvedValue(bigMd);
    getMemoryMdPressureMock.mockReturnValue({ tokens: 3900, lines: 110, overPressure: true });
    await runDeliveryCuratorForTurn({
      workspacePath: '/ws-sig',
      turnMessages: [userMsg('u1', '记住：端口是 5432'), assistantMsg('a1', '好')],
      settings,
    });
    expect(runMemoryCuratorMock).toHaveBeenCalledTimes(1);
    expect(
      (runMemoryCuratorMock.mock.calls[0]![0] as { mode?: string }).mode
    ).toBe('consolidate');
  });

  it('节流：整理未落盘且文件未变 → 不再重复触发；文件变化后恢复', async () => {
    getMemoryMdPressureMock.mockReturnValue({ tokens: 3900, lines: 110, overPressure: true });
    readMemoryMdMock.mockResolvedValue(bigMd);
    const turn = {
      workspacePath: '/ws-wall',
      turnMessages: [userMsg('u1', '改颜色'), assistantMsg('a1', '好了')],
      settings,
    };
    await runDeliveryCuratorForTurn(turn);
    await runDeliveryCuratorForTurn(turn);
    expect(runMemoryCuratorMock).toHaveBeenCalledTimes(1);

    readMemoryMdMock.mockResolvedValue('# 大记忆 v2\n- 条目\n');
    await runDeliveryCuratorForTurn(turn);
    expect(runMemoryCuratorMock).toHaveBeenCalledTimes(2);
  });

  it('retries pressure consolidation after a transient model failure without editing the file', async () => {
    vi.useFakeTimers();
    try {
      getMemoryMdPressureMock.mockReturnValue({ tokens: 3900, lines: 110, overPressure: true });
      readMemoryMdMock.mockResolvedValue(bigMd);
      runMemoryCuratorMock.mockResolvedValueOnce({ kind: 'failed', message: 'provider 503' });
      const turn = { workspacePath: '/pressure-failure', turnMessages: [userMsg('u1', '看看按钮')], settings };

      await runDeliveryCuratorForTurn(turn);
      await runDeliveryCuratorForTurn(turn);
      await vi.advanceTimersByTimeAsync(29_999);
      await runDeliveryCuratorForTurn(turn);
      expect(runMemoryCuratorMock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      await runDeliveryCuratorForTurn(turn);
      await runDeliveryCuratorForTurn(turn);
      expect(runMemoryCuratorMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('整理成功落盘 → 节流墙清除（仍超线时下一回合继续迭代压缩）', async () => {
    getMemoryMdPressureMock.mockReturnValue({ tokens: 3900, lines: 110, overPressure: true });
    readMemoryMdMock.mockResolvedValue(bigMd);
    runMemoryCuratorMock.mockResolvedValue({ kind: 'updated', written: true });
    const turn = {
      workspacePath: '/ws-iter',
      turnMessages: [userMsg('u1', '改颜色'), assistantMsg('a1', '好了')],
      settings,
    };
    await runDeliveryCuratorForTurn(turn);
    await runDeliveryCuratorForTurn(turn);
    expect(runMemoryCuratorMock).toHaveBeenCalledTimes(2);
  });

  it('节流墙挡住仅有测试命令的重试；显式记住可以破墙', async () => {
    getMemoryMdPressureMock.mockReturnValue({ tokens: 3900, lines: 110, overPressure: true });
    readMemoryMdMock.mockResolvedValue(bigMd);
    const tested = {
      workspacePath: '/ws-test-wall',
      turnMessages: [userMsg('u1', '跑一下'), assistantMsg('a1', '全绿', 'pnpm test')],
      settings,
    };
    await runDeliveryCuratorForTurn(tested);
    await runDeliveryCuratorForTurn(tested);
    expect(runMemoryCuratorMock).toHaveBeenCalledTimes(1);

    await runDeliveryCuratorForTurn({
      workspacePath: '/ws-test-wall',
      turnMessages: [userMsg('u2', '记住：端口是 5432'), assistantMsg('a2', '好')],
      settings,
    });
    expect(runMemoryCuratorMock).toHaveBeenCalledTimes(2);
  });

  it('未超压时显式记住不受整理节流墙影响', async () => {
    getMemoryMdPressureMock.mockReturnValue({ tokens: 3900, lines: 110, overPressure: true });
    readMemoryMdMock.mockResolvedValue(bigMd);
    await runDeliveryCuratorForTurn({
      workspacePath: '/ws-under',
      turnMessages: [userMsg('u1', '改颜色'), assistantMsg('a1', '好了')],
      settings,
    });
    getMemoryMdPressureMock.mockReturnValue({ tokens: 100, lines: 5, overPressure: false });
    await runDeliveryCuratorForTurn({
      workspacePath: '/ws-under',
      turnMessages: [userMsg('u2', '记住：端口是 5432'), assistantMsg('a2', '好')],
      settings,
    });
    expect(runMemoryCuratorMock).toHaveBeenCalledTimes(2);
    expect((runMemoryCuratorMock.mock.calls[1]![0] as { mode?: string }).mode).toBe('update');
  });

  it('压缩前整理未落盘后，仅测试命令的交付不再重试', async () => {
    getMemoryMdPressureMock.mockReturnValue({ tokens: 3900, lines: 110, overPressure: true });
    readMemoryMdMock.mockResolvedValue(bigMd);
    await runPreCompactCurator({
      workspacePath: '/ws-compact-wall',
      foldedMessages: foldedTurn(),
      settings,
    });
    await runDeliveryCuratorForTurn({
      workspacePath: '/ws-compact-wall',
      turnMessages: [userMsg('u1', '跑一下'), assistantMsg('a1', '全绿', 'pnpm test')],
      settings,
    });
    expect(runMemoryCuratorMock).toHaveBeenCalledTimes(1);
  });

  it('pre-compact：文件达压力线 → consolidate 模式；否则 update', async () => {
    getMemoryMdPressureMock.mockReturnValue({ tokens: 3900, lines: 110, overPressure: true });
    await runPreCompactCurator({
      workspacePath: '/ws-p',
      foldedMessages: foldedTurn(),
      settings,
    });
    expect(
      (runMemoryCuratorMock.mock.calls[0]![0] as { mode?: string }).mode
    ).toBe('consolidate');

    runMemoryCuratorMock.mockClear();
    getMemoryMdPressureMock.mockReturnValue({ tokens: 100, lines: 5, overPressure: false });
    await runPreCompactCurator({
      workspacePath: '/ws-p',
      foldedMessages: foldedTurn(),
      settings,
    });
    expect(
      (runMemoryCuratorMock.mock.calls[0]![0] as { mode?: string }).mode
    ).toBe('update');
  });
});

describe('pre-compact 卡点（无条件）', () => {
  it('settles a cancelled queued compaction without running it or skipping the preceding curator', async () => {
    vi.useFakeTimers();
    try {
      const workspacePath = '/cancel-queued-compaction';
      const controller = new AbortController();
      let finishEarlier!: (outcome: unknown) => void;
      runMemoryCuratorMock.mockImplementationOnce(() => new Promise((resolve) => { finishEarlier = resolve; }));
      const earlier = runDeliveryCuratorForTurn({
        workspacePath, settings, turnMessages: [userMsg('u1', 'Please remember our current convention.')],
      });
      await vi.advanceTimersByTimeAsync(0);

      const params = {
        workspacePath, settings, abortSignal: controller.signal,
        foldedMessages: foldedTurn('Abandoned workspace fact.', 'Old summary.'),
      };
      let settled = false;
      const pending = runPreCompactCurator(params).finally(() => { settled = true; }).catch(() => undefined);
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      const settledBeforeEarlier = settled;
      const readsWhileQueued = readMemoryMdMock.mock.calls.length;

      finishEarlier({ kind: 'nochange' });
      await Promise.all([earlier, pending]);
      expect(settledBeforeEarlier).toBe(true);
      expect(readsWhileQueued).toBe(1);
      expect(runMemoryCuratorMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts an in-flight pre-compact curator and only restores previously deferred material', async () => {
    vi.useFakeTimers();
    try {
      const workspacePath = '/cancel-running-compaction';
      const retained = 'Previous verified fixture preference.';
      const abandoned = 'Abandoned current compaction fixture.';
      runMemoryCuratorMock.mockResolvedValueOnce({ kind: 'failed', message: 'temporary provider failure' });
      await runDeliveryCuratorForTurn({
        workspacePath, settings, turnMessages: [userMsg('u1', `Please remember that ${retained}`)],
      });

      const controller = new AbortController();
      let finishCancelled!: (outcome: unknown) => void;
      runMemoryCuratorMock.mockImplementationOnce(() => new Promise((resolve) => { finishCancelled = resolve; }));
      const params = {
        workspacePath, settings, abortSignal: controller.signal,
        foldedMessages: foldedTurn(abandoned, 'Cancelled summary.'),
      };
      let settled = false;
      const pending = runPreCompactCurator(params).finally(() => { settled = true; }).catch(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      const model = runMemoryCuratorMock.mock.calls[1]?.[0] as { abortSignal: AbortSignal; material: string };
      expect(model.material).toContain(retained);
      expect(model.material).toContain(abandoned);

      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      const settledBeforeProvider = settled;
      const providerAborted = model.abortSignal.aborted;
      finishCancelled({ kind: 'failed', message: 'late provider failure' });
      await pending;
      await vi.advanceTimersByTimeAsync(30_000);
      await runDeliveryCuratorForTurn({
        workspacePath, settings, turnMessages: [userMsg('u2', 'Check the button color.')],
      });

      expect(settledBeforeProvider).toBe(true);
      expect(providerAborted).toBe(true);
      expect(runMemoryCuratorMock).toHaveBeenCalledTimes(3);
      const retried = (runMemoryCuratorMock.mock.calls[2]![0] as { material: string }).material;
      expect(retried).toContain(retained);
      expect(retried).not.toContain(abandoned);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { kind: 'failed', message: 'temporary provider failure' },
    { kind: 'rejected', reasons: ['concurrent-change'] },
  ])('retries folded history after a transient $kind result', async (outcome) => {
    vi.useFakeTimers();
    try {
      const workspacePath = '/folded-memory';
      const fact = 'This workspace permanently uses port 6543.';
      runMemoryCuratorMock.mockResolvedValueOnce(outcome);
      await runPreCompactCurator({
        workspacePath,
        settings,
        foldedMessages: foldedTurn(fact, 'Understood.'),
      });

      const nextTurn = { workspacePath, settings, turnMessages: [userMsg('u2', 'Check the button color.')] };
      await runDeliveryCuratorForTurn(nextTurn);
      expect(runMemoryCuratorMock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(30_000);
      await runDeliveryCuratorForTurn({ ...nextTurn, workspacePath: '/other-workspace' });
      expect(runMemoryCuratorMock).toHaveBeenCalledTimes(1);
      await runDeliveryCuratorForTurn(nextTurn);

      expect(runMemoryCuratorMock).toHaveBeenCalledTimes(2);
      expect(runMemoryCuratorMock.mock.calls[1]?.[0]).toMatchObject({
        workspacePath,
        material: expect.stringContaining(fact),
      });
      await runDeliveryCuratorForTurn(nextTurn);
      expect(runMemoryCuratorMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('同一工作区的整理依序读取刚保存的记忆，其他工作区不受阻塞', async () => {
    let finishFirst!: (value: unknown) => void;
    const firstResult = new Promise((resolve) => { finishFirst = resolve; });
    runMemoryCuratorMock.mockImplementationOnce(() => firstResult);
    const turn = (workspacePath: string, fact: string) => runDeliveryCuratorForTurn({
      workspacePath,
      turnMessages: [userMsg('u1', `记住：${fact}`)],
      settings,
    });

    const first = turn('/shared', '先使用 pnpm');
    const second = turn('/shared', '端口是 5432');
    await turn('/other', '使用 npm');
    expect(runMemoryCuratorMock.mock.calls.map(([call]) => call)).toEqual([
      expect.objectContaining({ workspacePath: '/shared' }),
      expect.objectContaining({ workspacePath: '/other' }),
    ]);

    const saved = '# 记忆\n- 使用 pnpm\n';
    readMemoryMdMock.mockResolvedValue(saved);
    finishFirst({ kind: 'updated', content: saved });
    await Promise.all([first, second]);
    expect(runMemoryCuratorMock.mock.calls[2]?.[0]).toMatchObject({
      currentMd: saved,
      material: expect.stringContaining('端口是 5432'),
    });
  });

  it('starts compaction deadlines at enqueue time and delivery deadlines when they can run', async () => {
    vi.useFakeTimers();
    try {
      const started = Date.now();
      let finishFirst!: (value: unknown) => void;
      runMemoryCuratorMock.mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }));
      const workspacePath = '/deadline-queue';
      const delivery = {
        workspacePath,
        turnMessages: [userMsg('u1', '记住：使用 pnpm')],
        settings,
      };
      const first = runDeliveryCuratorForTurn(delivery);
      await vi.advanceTimersByTimeAsync(1_000);
      const compact = runPreCompactCurator({ workspacePath, foldedMessages: foldedTurn(), settings });
      const queued = runDeliveryCuratorForTurn(delivery);
      await vi.advanceTimersByTimeAsync(5_000);
      finishFirst({ kind: 'nochange' });
      await Promise.all([first, compact, queued]);

      expect(runMemoryCuratorMock.mock.calls.map(([call]) => (call as { writeDeadlineMs: number }).writeDeadlineMs))
        .toEqual([started + 120_000, started + 21_000, started + 126_000]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('压缩等待期间到达 20 秒时取消排队任务，也不会越过仍在运行的交付', async () => {
    vi.useFakeTimers();
    try {
      let finishFirst!: (value: unknown) => void;
      runMemoryCuratorMock.mockImplementationOnce(() => new Promise((resolve) => {
        finishFirst = resolve;
      }));
      const turn = {
        workspacePath: '/shared-timeout',
        turnMessages: [userMsg('u1', '记住：使用 pnpm')],
        settings,
      };
      const first = runDeliveryCuratorForTurn(turn);
      const compact = runPreCompactCurator({
        workspacePath: turn.workspacePath,
        foldedMessages: foldedTurn(),
        settings,
      });
      const next = runDeliveryCuratorForTurn(turn);

      await vi.advanceTimersByTimeAsync(20_100);
      await compact;
      expect(getLastCuratorOutcome(turn.workspacePath)).toMatchObject({ kind: 'timeout' });
      expect(runMemoryCuratorMock).toHaveBeenCalledTimes(1);

      finishFirst({ kind: 'nochange' });
      await Promise.all([first, next]);
      expect(runMemoryCuratorMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('空来源不读取项目记忆，也不调用模型', async () => {
    await runPreCompactCurator({ workspacePath: '/ws', foldedMessages: [], settings });
    expect(readMemoryMdMock).not.toHaveBeenCalled();
    expect(runMemoryCuratorMock).not.toHaveBeenCalled();
    expect(getLastCuratorOutcome('/ws')).toBeUndefined();
  });

  it('骨架行 → 素材含轮次问答，curator 被调一次', async () => {
    await runPreCompactCurator({
      workspacePath: '/ws',
      foldedMessages: foldedTurn('端口是几', '5432'),
      settings,
    });
    expect(runMemoryCuratorMock).toHaveBeenCalledTimes(1);
    const call = runMemoryCuratorMock.mock.calls[0]![0] as { material: string };
    expect(call.material).toContain('端口是几');
    expect(call.material).toContain('5432');
    expect(getLastCuratorOutcome('/ws')).toMatchObject({ kind: 'nochange', trigger: 'compact' });
  });

  it('超时（20s）→ abort 在飞会话并记录 timeout，不阻塞', async () => {
    vi.useFakeTimers();
    try {
      let capturedSignal: AbortSignal | undefined;
      runMemoryCuratorMock.mockImplementation((...callArgs: unknown[]) => {
        capturedSignal = (callArgs[0] as { abortSignal?: AbortSignal } | undefined)?.abortSignal;
        return new Promise(() => undefined);
      });
      const pending = runPreCompactCurator({
        workspacePath: '/ws-timeout',
        foldedMessages: foldedTurn(),
        settings,
      });
      await vi.advanceTimersByTimeAsync(20_100);
      await pending;
      expect(capturedSignal?.aborted).toBe(true);
      expect(getLastCuratorOutcome('/ws-timeout')).toMatchObject({ kind: 'timeout', trigger: 'compact' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves explicit material from a timed-out model, ignoring its late result', async () => {
    vi.useFakeTimers();
    try {
      let finish!: (value: unknown) => void;
      runMemoryCuratorMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      const workspacePath = '/retry-aborted';
      const routine = { workspacePath, turnMessages: [userMsg('u2', '看看按钮')], settings };
      const pending = runDeliveryCuratorForTurn({ ...routine, turnMessages: [userMsg('u1', '记住：端口是 5432')] });

      await vi.advanceTimersByTimeAsync(120_000);
      await pending;
      const call = runMemoryCuratorMock.mock.calls[0]?.[0] as { abortSignal: AbortSignal };
      expect(call.abortSignal.aborted).toBe(true);
      expect(getLastCuratorOutcome(workspacePath)).toMatchObject({ kind: 'timeout' });

      finish({ kind: 'updated', content: 'late result' });
      await runDeliveryCuratorForTurn(routine);
      expect(runMemoryCuratorMock).toHaveBeenCalledTimes(1);
      expect(getLastCuratorOutcome(workspacePath)).toMatchObject({ kind: 'timeout' });

      await vi.advanceTimersByTimeAsync(30_000);
      await runDeliveryCuratorForTurn(routine);
      expect(runMemoryCuratorMock.mock.calls[1]?.[0]).toMatchObject({
        material: expect.stringContaining('端口是 5432'),
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
