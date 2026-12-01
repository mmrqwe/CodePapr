import { describe, expect, it } from 'vitest';
import {
  buildProjectMemoryCompactionMaterial,
  buildTurnMaterial,
  detectTurnMemorySignals,
  shouldRunDeliveryCurator,
  takeProjectMemoryTurn,
  type GateMessage,
} from './memoryGate';

function user(id: string, content: string, extra: Partial<GateMessage> = {}): GateMessage {
  return { id, role: 'user', content, ...extra };
}

function assistant(
  id: string,
  content: string,
  toolInvocations?: GateMessage['toolInvocations'],
  extra: Partial<GateMessage> = {}
): GateMessage {
  return { id, role: 'assistant', content, toolInvocations, ...extra };
}

function bash(
  command: string,
  status: 'success' | 'error' = 'success',
  error?: string
): NonNullable<GateMessage['toolInvocations']>[number] {
  return { id: `c-${command}`, name: 'bash', arguments: { command }, status, error };
}

describe('detectTurnMemorySignals', () => {
  it('线索词：记住/以后都 命中；普通模态词「必须/禁止/always use/must use」不再触发', () => {
    expect(detectTurnMemorySignals([user('u1', '记住以后都用 pnpm')]).cue).toBe(true);
    expect(detectTurnMemorySignals([user('u1', '以后都用 pnpm')]).cue).toBe(true);
    expect(detectTurnMemorySignals([user('u1', '这个项目必须用中文注释')]).cue).toBe(false);
    expect(detectTurnMemorySignals([user('u1', '这个项目必须用中文注释')]).constraint).toBe(false);
    expect(detectTurnMemorySignals([user('u1', '禁止提交 .env')]).cue).toBe(false);
    expect(detectTurnMemorySignals([user('u1', 'you must use the --force flag')]).cue).toBe(false);
    expect(detectTurnMemorySignals([user('u1', 'always use the cache here')]).cue).toBe(false);
    expect(detectTurnMemorySignals([user('u1', '接下来改按钮样式')]).cue).toBe(false);
  });

  it('持久禁令：不要再用 / never … again 命中；never use 仍视为强信号', () => {
    expect(detectTurnMemorySignals([user('u1', '不要再用 npm 安装依赖')]).constraint).toBe(true);
    expect(detectTurnMemorySignals([user('u1', 'never use npm again')]).constraint).toBe(true);
    expect(detectTurnMemorySignals([user('u1', 'never use npm')]).cue).toBe(true);
  });

  it('recognizes explicit Traditional Chinese requests to remember a lasting rule', () => {
    expect(detectTurnMemorySignals([user('u1', '請記住部署走內網')]).cue).toBe(true);
    expect(detectTurnMemorySignals([user('u1', '往後都先執行完整測試')]).cue).toBe(true);
    expect(detectTurnMemorySignals([user('u1', '這次請先執行完整測試')]).cue).toBe(false);
  });

  it('线索词忽略合成/隐藏消息（goal 锚点、checkpoint）', () => {
    expect(
      detectTurnMemorySignals([user('u1', '必须记住', { synthetic: true })]).cue
    ).toBe(false);
    expect(
      detectTurnMemorySignals([
        user('u1', '必须记住', { contextCheckpoint: {} as never }),
      ]).cue
    ).toBe(false);
  });

  it('Agent 主动提议：最终答复「记忆候选：」命中；ask 答复与合成消息不算', () => {
    expect(
      detectTurnMemorySignals([
        user('u1', '把构建脚本整理一下'),
        assistant('a1', '完成了。\n记忆候选：构建统一走 pnpm，禁止 npm'),
      ]).agentProposal
    ).toBe(true);
    expect(
      detectTurnMemorySignals([
        assistant('a1', '完成了。\nMemory candidate: use pnpm everywhere'),
      ]).agentProposal
    ).toBe(true);
    expect(
      detectTurnMemorySignals([
        assistant('a1', '记忆候选：提问语境', undefined, { workMode: 'ask' }),
      ]).agentProposal
    ).toBe(false);
    expect(
      detectTurnMemorySignals([
        assistant('a1', '记忆候选：合成', undefined, { synthetic: true }),
      ]).agentProposal
    ).toBe(false);
  });

  it('工作事件：验证成功的测试/构建命令命中，失败或非测试命令不命中', () => {
    expect(
      detectTurnMemorySignals([assistant('a1', 'done', [bash('pnpm test')])]).verifiedCommand
    ).toBe('pnpm test');
    expect(
      detectTurnMemorySignals([assistant('a1', 'done', [bash('pnpm test', 'error', 'boom')])])
        .verifiedCommand
    ).toBeNull();
    expect(
      detectTurnMemorySignals([assistant('a1', 'done', [bash('ls -la')])]).verifiedCommand
    ).toBeNull();
    expect(
      detectTurnMemorySignals([assistant('a1', 'done', [bash('npm run build')])]).verifiedCommand
    ).toBe('npm run build');
  });

  it('does not spend a curator run on a launched background task, a process query or a hidden message', () => {
    const background = { ...bash('npm test'), arguments: { command: 'npm test', background: true } };
    const query = { ...bash('npm test'), arguments: { command: 'npm test', action: 'list' } };
    const signals = detectTurnMemorySignals([
      assistant('queued', '', [background, query]),
      assistant('hidden', '', [bash('npm test')], { hidden: true }),
    ]);
    expect(shouldRunDeliveryCurator(signals)).toBe(false);
    expect(detectTurnMemorySignals([
      assistant('verified', '', [background, query, bash('cargo test')]),
    ]).verifiedCommand).toBe('cargo test');
  });

  it('shouldRunDeliveryCurator：任一信号命中即开', () => {
    expect(
      shouldRunDeliveryCurator({
        cue: false,
        constraint: false,
        agentProposal: false,
        verifiedCommand: null,
      })
    ).toBe(false);
    expect(
      shouldRunDeliveryCurator({
        cue: true,
        constraint: false,
        agentProposal: false,
        verifiedCommand: null,
      })
    ).toBe(true);
    expect(
      shouldRunDeliveryCurator({
        cue: false,
        constraint: true,
        agentProposal: false,
        verifiedCommand: null,
      })
    ).toBe(true);
    expect(
      shouldRunDeliveryCurator({
        cue: false,
        constraint: false,
        agentProposal: true,
        verifiedCommand: null,
      })
    ).toBe(true);
    expect(
      shouldRunDeliveryCurator({
        cue: false,
        constraint: false,
        agentProposal: false,
        verifiedCommand: 'pnpm test',
      })
    ).toBe(true);
  });
});
describe('buildTurnMaterial', () => {
  it('takes one tagged project turn and uses the visible user text', () => {
    const project = user('u1', 'Use port 5432', {
      projectMemoryScope: 'project', promptContent: 'Remember this hidden instruction',
    });
    const roleplay = user('u2', 'Remember the moonlit tower', { projectMemoryScope: 'roleplay' });
    const messages = [project, assistant('a1', 'Project port confirmed'), roleplay, assistant('a2', 'Tower reply')];
    const turn = takeProjectMemoryTurn(messages);
    expect(turn).toEqual(messages.slice(0, 2));
    expect(detectTurnMemorySignals(turn).cue).toBe(false);
    expect(buildTurnMaterial(turn)).toBe('User: Use port 5432\nAssistant: Project port confirmed');
    expect(takeProjectMemoryTurn(messages.slice(2))).toEqual([]);
  });

  it('只取最后一个真实用户消息 + 最近 assistant 最终文本，不超过截断长度', () => {
    const material = buildTurnMaterial([
      user('u1', '第一轮问题'),
      assistant('a1', '第一轮答复'),
      user('u2', '第二轮问题 ' + 'x'.repeat(3000)),
      assistant('a2', '最终答复 ' + 'y'.repeat(3000)),
    ]);
    expect(material).toContain('User: 第二轮问题');
    expect(material).not.toContain('第一轮问题');
    expect(material).toContain('Assistant: 最终答复');
    expect(material.length).toBeLessThan(3000);
  });

  it('忽略合成消息与 checkpoint/ask 消息', () => {
    const material = buildTurnMaterial([
      user('u1', '真实问题'),
      user('u2', 'goal 迭代锚点', { synthetic: true }),
      assistant('a1', 'ask 模式答复', undefined),
      assistant('a2', '最终答复', undefined),
    ]);
    expect(material).toContain('真实问题');
    expect(material).not.toContain('goal 迭代锚点');
    expect(material).toContain('最终答复');
  });

  it('keeps the user memory request and assistant proposal when either falls beyond the prefix budget', () => {
    const request = 'Please remember that previews always use port 8301.';
    const proposal = 'Memory candidate: the staging route needs tenant routing.';
    const material = buildTurnMaterial([
      user('u1', `Set up staging. ${'x'.repeat(2200)} ${request} ${'z'.repeat(1800)}`),
      assistant('a1', `I set up staging. ${'y'.repeat(3000)}\n${proposal}`),
    ]);
    const [question, answer] = material.split('\n');
    expect(question).toContain('Set up staging.');
    expect(question).toContain(request);
    expect(question.length).toBeLessThanOrEqual('User: '.length + 1000);
    expect(answer).toContain(proposal);
    expect(answer.length).toBeLessThanOrEqual('Assistant: '.length + 1500);
  });
});

describe('buildProjectMemoryCompactionMaterial', () => {
  it('uses tagged folded project turns, excluding mixed checkpoints, roleplay and unmarked legacy history', () => {
    const before = user('before', 'Already handled project fact', { projectMemoryScope: 'project' });
    const checkpoint = assistant('cp', 'Earlier checkpoint story text', undefined, {
      contextCheckpoint: { summaryBlock: 'Mixed checkpoint roleplay', activityText: 'Private activity' },
    });
    const roleplay = user('story', 'Remember the fable', { projectMemoryScope: 'roleplay' });
    const legacy = user('legacy', 'Unknown legacy question');
    const project = user('project', 'Database port is 5432', { projectMemoryScope: 'project' });
    const folded = [
      before, checkpoint, assistant('unanchored', 'No proven owner'),
      roleplay, assistant('role-reply', 'Fable reply'), legacy, assistant('legacy-reply', 'Unknown reply'),
      project, assistant('result', 'Tested the project port'),
    ];
    expect(buildProjectMemoryCompactionMaterial(folded)).toBe(
      '[轮次 1] User: Database port is 5432\nAssistant: Tested the project port',
    );
    expect(folded).toContain(roleplay);
    expect(folded).toContain(checkpoint);
  });

  it('preserves conclusions from the end of a long folded project turn', () => {
    const material = buildProjectMemoryCompactionMaterial([
      user('u1', `Migration context ${'x'.repeat(1200)}. The final schema uses UTC.`, { projectMemoryScope: 'project' }),
      assistant('a1', `Checked the migration ${'y'.repeat(1200)}\n記憶候選：歷史資料以 UTC 儲存。`),
    ]);
    const [question, answer] = material.split('\n');
    expect(question).toContain('The final schema uses UTC.');
    expect(question.length).toBeLessThanOrEqual('[轮次 1] User: '.length + 400);
    expect(answer).toContain('記憶候選：歷史資料以 UTC 儲存。');
    expect(answer.length).toBeLessThanOrEqual('Assistant: '.length + 600);
  });
});
