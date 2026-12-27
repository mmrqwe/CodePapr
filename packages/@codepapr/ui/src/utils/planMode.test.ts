import { describe, expect, it } from 'vitest';
import {
  buildQuestionAnswerAction,
  isApprovalAnswer,
  parseDecisionOptionCards,
} from './planMode';

describe('parseDecisionOptionCards', () => {
  it('parses decision cards with numbered options', () => {
    const parsed = parseDecisionOptionCards(`
先确认关键前提。

## 待确认选项 | 你希望系统采用什么技术栈？
1. c#+ts+electron
2. rust+tauri
3. mac原生
4. 其它（请说明）

补充说明：如果你不确定，我会后续给默认推荐。

## 临时结论
确认技术栈后再输出最终计划。
`);

    expect(parsed.questions).toHaveLength(1);
    expect(parsed.questions[0]).toMatchObject({
      question: '你希望系统采用什么技术栈？',
      options: [
        { label: 'c#+ts+electron' },
        { label: 'rust+tauri' },
        { label: 'mac原生' },
        { label: '其它（请说明）' },
      ],
    });
    expect(parsed.questions[0]?.note).toContain('补充说明');
    expect(parsed.remainderContent).toContain('临时结论');
    expect(parsed.remainderContent).toContain('先确认关键前提');
  });

  it('falls back to plain content when no decision card is present', () => {
    const parsed = parseDecisionOptionCards('直接输出普通计划。');

    expect(parsed.questions).toEqual([]);
    expect(parsed.remainderContent).toBe('直接输出普通计划。');
  });

  it('leaves documentation, quoted JSON and fenced examples alone', () => {
    for (const example of [
      'This is a data example: {"decisionCards":[{"question":"Proceed?","options":["Approve"]}]}',
      '```md\n## Decision | Execute?\n1. Approve\n```',
      '~~~md\n## Decision | Execute?\n1. Approve\n~~~',
      '    ## Decision | Execute?\n    1. Approve',
      '## Decision | Example only\n```\n1. Approve\n```',
    ]) {
      expect(parseDecisionOptionCards(example)).toEqual({ questions: [], remainderContent: example.trim() });
    }
  });

  it('finds a real choice after a fenced code example and keeps the example intact', () => {
    const sample = '````md\n```\n## Decision | Fake?\n1. Approve\n```\n````';
    const result = parseDecisionOptionCards(sample + '\n\n## Decision | Real?\n1. A\n2. B');
    expect(result.questions.map((q) => q.question)).toEqual(['Real?']);
    expect(result.remainderContent).toBe(sample);
  });

  it('reads standalone JSON but never hides the rest of a plan', () => {
    const json = '{"decisionCards":[{"question":"Pick one","options":["A","B"]}]}';
    expect(parseDecisionOptionCards(json).questions[0]?.question).toBe('Pick one');
    expect(parseDecisionOptionCards('Reference\n```json\n' + json + '\n```\nEnd').remainderContent)
      .toContain('End');
  });

  it('parses structured decisionCards json blocks', () => {
    const parsed = parseDecisionOptionCards(`\`\`\`json
{
  "decisionCards": [
    {
      "question": "你希望系统采用什么技术栈？",
      "options": [
        { "label": "c#+ts+electron", "description": "现有团队栈一致" },
        { "label": "rust+tauri" }
      ],
      "note": "如果你不确定，我会给默认推荐。"
    }
  ],
  "remainderContent": "确认技术栈后再输出最终计划。"
}
\`\`\``);

    expect(parsed.questions).toHaveLength(1);
    expect(parsed.questions[0]?.question).toBe('你希望系统采用什么技术栈？');
    expect(parsed.questions[0]?.options?.[0]).toMatchObject({
      label: 'c#+ts+electron',
      description: '现有团队栈一致',
    });
    expect(parsed.remainderContent).toContain('确认技术栈后再输出最终计划');
  });
});

describe('buildQuestionAnswerAction', () => {
  it('keeps the flow inside plan mode after the user chooses an option', () => {
    const action = buildQuestionAnswerAction({
      question: {
        question: '你希望系统采用什么技术栈？',
        header: '技术栈',
        options: [{ label: 'rust+tauri' }],
      },
      selected: [{ label: 'rust+tauri' }],
      lang: 'zh-CN',
    });

    expect(action).toMatchObject({
      mode: 'plan',
      label: '选择了「rust+tauri」',
    });
    expect(action.prompt).toContain('你希望系统采用什么技术栈？');
    expect(action.prompt).toContain('rust+tauri');
    expect(action.prompt).toContain('不要开始执行');
  });

  it('uses the full question text (not the truncated header) in the answer prompt', () => {
    const action = buildQuestionAnswerAction({
      question: {
        question: '你希望系统采用什么技术栈？React 还是 Vue，还是 Rust + Tauri？',
        header: '技术栈',
        options: [{ label: 'rust+tauri' }, { label: 'react+vite' }],
      },
      selected: [{ label: 'rust+tauri' }],
      lang: 'zh-CN',
    });

    expect(action.prompt).toContain('你希望系统采用什么技术栈？React 还是 Vue，还是 Rust + Tauri？');
    // 使用完整问题文本，而非旧的「header 截断」格式
    expect(action.prompt).not.toContain('对问题「技术栈」');
  });

  it('joins multiple selected options into a multi-select answer', () => {
    const action = buildQuestionAnswerAction({
      question: {
        question: '需要哪些模块？',
        header: '模块',
        multiple: true,
        options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }],
      },
      selected: [{ label: 'A' }, { label: 'C' }],
      lang: 'zh-CN',
    });

    expect(action.prompt).toContain('选择了「A、C」');
    expect(action.label).toBe('选择了「A、C」');
  });

  it('supports en prompts', () => {
    const action = buildQuestionAnswerAction({
      question: {
        question: 'Which stack?',
        header: 'Stack',
        options: [{ label: 'Rust' }],
      },
      selected: [{ label: 'Rust' }],
      lang: 'en',
    });

    expect(action.prompt).toContain('Which stack?');
    expect(action.prompt).toContain('Do not start execution');
  });

  it('supports zh-TW prompts', () => {
    const action = buildQuestionAnswerAction({
      question: {
        question: '你希望系統採用什麼技術棧？',
        header: '技術棧',
        options: [{ label: 'rust+tauri' }],
      },
      selected: [{ label: 'rust+tauri' }],
      lang: 'zh-TW',
    });

    expect(action.prompt).toContain('你希望系統採用什麼技術棧？');
    expect(action.prompt).toContain('不要開始執行');
  });

  it('carries the source message id for answered-state marking', () => {
    const action = buildQuestionAnswerAction({
      question: {
        question: 'Proceed?',
        header: 'Confirm',
        options: [{ label: 'Yes' }],
      },
      selected: [{ label: 'Yes' }],
      lang: 'en',
      sourceMessageId: 'msg-42',
    });

    expect(action.sourceMessageId).toBe('msg-42');
  });

  it('supports custom text answers when user inputs custom thoughts', () => {
    const action = buildQuestionAnswerAction({
      question: {
        question: '你希望系统采用什么技术栈？',
        header: '技术栈',
        options: [{ label: 'rust+tauri' }, { label: 'react+vite' }],
      },
      customText: '我想要使用 SvelteKit + Electron',
      lang: 'zh-CN',
    });

    expect(action.label).toBe('自定义回答：「我想要使用 SvelteKit + Electron」');
    expect(action.prompt).toContain('用户对问题「你希望系统采用什么技术栈？」的自定义回答：「我想要使用 SvelteKit + Electron」');
    expect(action.prompt).toContain('不要开始执行');
  });

  it('supports selected options combined with custom note/thoughts', () => {
    const action = buildQuestionAnswerAction({
      question: {
        question: '需要哪些功能？',
        header: '功能',
        options: [{ label: '暗黑模式' }, { label: '国际化' }],
      },
      selected: [{ label: '暗黑模式' }],
      customText: '另外需要支持自定义主题色',
      lang: 'zh-CN',
    });

    expect(action.label).toContain('选择了「暗黑模式」，补充：「另外需要支持自定义主题色」');
    expect(action.prompt).toContain('选择了「暗黑模式」，并补充了想法：「另外需要支持自定义主题色」');
    expect(action.prompt).toContain('不要开始执行');
  });

  it('supports custom text answers in en and zh-TW', () => {
    const actionEn = buildQuestionAnswerAction({
      question: { question: 'Which DB?', header: 'DB' },
      customText: 'Use PostgreSQL with Prisma',
      lang: 'en',
    });
    expect(actionEn.label).toBe('Custom answer: "Use PostgreSQL with Prisma"');
    expect(actionEn.prompt).toContain('Custom answer to question "Which DB?": "Use PostgreSQL with Prisma"');

    const actionTw = buildQuestionAnswerAction({
      question: { question: '資料庫選擇？', header: 'DB' },
      customText: '使用 SQLite 即可',
      lang: 'zh-TW',
    });
    expect(actionTw.label).toBe('自訂回答：「使用 SQLite 即可」');
    expect(actionTw.prompt).toContain('用戶對問題「資料庫選擇？」的自訂回答：「使用 SQLite 即可」');
  });
});

describe('isApprovalAnswer / approval semantics in question answers', () => {
  it('detects approval-style option labels and rejects negations', () => {
    expect(isApprovalAnswer(['批准实施'])).toBe(true);
    expect(isApprovalAnswer(['开始执行'])).toBe(true);
    expect(isApprovalAnswer(['Approve and proceed'])).toBe(true);
    expect(isApprovalAnswer(['继续T5/T6工作'])).toBe(false);
    expect(isApprovalAnswer(['不批准'])).toBe(false);
    expect(isApprovalAnswer(["Don't approve"])).toBe(false);
    expect(isApprovalAnswer([])).toBe(false);
  });

  it.each([
    'Disapprove', 'Unapproved', "Don’t proceed", 'Proceed with review only', 'Approve later?',
    '批准后再执行', '等待批准', '暂缓执行计划', '無需批准', '不予批准實施', '批准实施，但先等我',
  ])('does not turn a partial or ambiguous match into permission to act (%s)', (label) => {
    expect(isApprovalAnswer([label])).toBe(false);
  });

  it('keeps a qualified or mixed answer in planning mode', () => {
    const approve = { label: 'Approve' };
    const question = { header: 'Plan', question: 'Ready?', options: [approve, { label: 'Wait' }] };
    expect(isApprovalAnswer(['Approve', 'Wait'])).toBe(false);
    for (const action of [
      { question, selected: [approve], customText: 'Wait until I finish the review' },
      { question: { ...question, multiple: true }, selected: [approve] },
      { question, selected: question.options },
    ]) {
      const answer = buildQuestionAnswerAction({ ...action, lang: 'en' });
      expect(answer.prompt).toContain('Do not start execution');
      expect(answer.prompt).not.toContain('approval to execute');
    }
  });

  it('turns an approval-style option into execution authorization (zh-CN)', () => {
    const action = buildQuestionAnswerAction({
      question: {
        question: '是否批准按下方Plan进入实施？',
        header: 'T5/T6 Plan确认',
        options: [{ label: '批准实施' }, { label: '只做T6验证' }],
      },
      selected: [{ label: '批准实施' }],
      lang: 'zh-CN',
    });
    expect(action.prompt).toContain('执行授权');
    expect(action.prompt).toContain('开始实施');
    expect(action.prompt).not.toContain('不要开始执行');
    expect(action.prompt).toContain('不要再调用 question');
  });

  it('authorizes execution in en and zh-TW too', () => {
    const actionEn = buildQuestionAnswerAction({
      question: { question: 'Proceed with the plan?', header: 'Plan', options: [{ label: 'Approve' }] },
      selected: [{ label: 'Approve' }],
      lang: 'en',
    });
    expect(actionEn.prompt).toContain('approval to execute');
    expect(actionEn.prompt).not.toContain('Do not start execution');

    const actionTw = buildQuestionAnswerAction({
      question: { question: '是否批准進入實施？', header: 'Plan', options: [{ label: '批准實施' }] },
      selected: [{ label: '批准實施' }],
      lang: 'zh-TW',
    });
    expect(actionTw.prompt).toContain('執行授權');
    expect(actionTw.prompt).not.toContain('不要開始執行');
  });

  it('custom text alone never counts as approval', () => {
    const action = buildQuestionAnswerAction({
      question: { question: '怎么继续？', header: '继续' },
      customText: '批准实施',
      lang: 'zh-CN',
    });
    expect(action.prompt).toContain('不要开始执行');
    expect(action.prompt).not.toContain('执行授权');
  });
});
