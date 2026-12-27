import type { WorkMode } from '../../utils/agentPrompts';
import type { Lang } from '../../utils/i18n';

type Example = [label: string, prompt: string];
interface WelcomeCopy {
  title: string;
  hint: string;
  setup: string;
  projects: string;
  resume: string;
  chat: string;
  overview: Example;
  review: Example;
  tests: Example;
  explain: Example;
  plan: Example;
  risks: Example;
  timer: Example;
  chart: Example;
  notes: Example;
}

const copy: Record<Lang, WelcomeCopy> = {
  'zh-CN': {
    title: '从哪里开始？',
    hint: '选一个示例填入草稿，编辑后再发送。',
    setup: '在 LLM 设置里选择主模型，点「编辑配置」填写 API Key 或连接本地模型。',
    projects: '打开项目',
    resume: '点击示例会追加到现有草稿。',
    chat: '在下方写一条消息，开始对话。',
    overview: ['了解项目结构', '请从项目入口开始，介绍核心模块如何协作，并列出本地启动和测试命令。请只读分析。'],
    review: ['审查当前改动', '请审查工作区里尚未提交的改动。先列出最可能影响用户的缺陷，附文件位置和复现步骤。请勿修改文件。'],
    tests: ['补充回归测试', '请找出当前改动里最缺少测试的行为，补一个能复现问题的回归测试并运行它，先不要改业务逻辑。'],
    explain: ['追踪一条调用链', '请选择一个有代表性的功能，从用户操作跟踪到最终结果，标注关键文件和函数。'],
    plan: ['规划下一次迭代', '根据项目现状，按影响和成本安排下一次迭代。请列出验收标准和测试方法，等我确认后再实施。'],
    risks: ['评估改动风险', '请分析当前改动的影响范围，列出可能回归的功能、验证顺序和回退方案。'],
    timer: ['专注计时器', '做一个简洁的专注计时器，可以切换专注和休息，支持暂停与重置。'],
    chart: ['数据图表', '做一个能导入本地 CSV 的图表工具，可以选择列、筛选数据并查看趋势。'],
    notes: ['灵感便签', '做一个本地便签应用，支持按标签搜索、置顶和撤销删除。'],
  },
  'zh-TW': {
    title: '從哪裡開始？',
    hint: '選一個範例填入草稿，編輯後再傳送。',
    setup: '在 LLM 設定中選擇主模型，按「編輯配置」填寫 API Key 或連接本機模型。',
    projects: '開啟專案',
    resume: '點選範例會附加到現有草稿。',
    chat: '在下方寫一則訊息，開始對話。',
    overview: ['了解專案結構', '請從專案進入點開始，介紹核心模組如何協作，並列出本機啟動和測試指令。請僅做唯讀分析。'],
    review: ['審查目前的變更', '請審查工作區尚未提交的變更。先列出最可能影響使用者的問題，附檔案位置和重現步驟。請勿修改檔案。'],
    tests: ['補充回歸測試', '請找出目前變更中最缺少測試的行為，補一個能重現問題的回歸測試並執行，先不要改業務邏輯。'],
    explain: ['追蹤一條呼叫鏈', '請選一項有代表性的功能，從使用者操作追蹤到最終結果，標註關鍵檔案和函式。'],
    plan: ['規劃下一次更新', '根據專案現況，按影響和成本安排下一次更新。請列出驗收標準和測試方法，等我確認後再實作。'],
    risks: ['評估變更風險', '請分析目前變更的影響範圍，列出可能受影響的功能、驗證順序和復原方案。'],
    timer: ['專注計時器', '製作簡潔的專注計時器，可以切換專注和休息，支援暫停與重設。'],
    chart: ['資料圖表', '製作能匯入本機 CSV 的圖表工具，可以選擇欄位、篩選資料並查看趨勢。'],
    notes: ['靈感便箋', '製作本機便箋應用程式，支援依標籤搜尋、置頂和復原刪除。'],
  },
  en: {
    title: 'Where would you like to start?',
    hint: 'Start with an example. You can edit it before sending.',
    setup: 'Choose a primary model in LLM settings, then select Edit Profile to add an API key or connect a local model.',
    projects: 'Open project',
    resume: 'Choose an example to append it to your draft.',
    chat: 'Write a message below to start a conversation.',
    overview: ['Explore the project', 'Walk me through the entry point and how the main modules work together. List the commands to run and test the project locally. Keep the review read-only.'],
    review: ['Review current changes', 'Review my uncommitted changes. Start with the bugs most likely to affect users and include file locations and reproduction steps. Leave the files unchanged.'],
    tests: ['Add a regression test', 'Find a gap in test coverage for the current changes. Add and run a regression test that reproduces the issue. Leave the application logic unchanged for now.'],
    explain: ['Trace a feature', 'Pick a representative feature and trace it from a user action to the result. Show the key files and functions along the way.'],
    plan: ['Plan the next iteration', 'Prioritize the next iteration by impact and effort. Include acceptance criteria and a test plan. Wait for my approval before implementation.'],
    risks: ['Assess regression risks', 'Trace the impact of the current changes. Identify likely regressions and suggest a verification order and a rollback plan.'],
    timer: ['Focus timer', 'Build a simple timer with focus and break sessions, pause and reset.'],
    chart: ['CSV chart viewer', 'Build a chart viewer for local CSV files with column selection, filters and a trend view.'],
    notes: ['Quick notes', 'Build a local notes app with tag search, pinned notes and undo for deleted notes.'],
  },
};

export function welcomeCopy(lang: Lang, mode: WorkMode) {
  const c = copy[lang];
  const examples = mode === 'app' ? [c.timer, c.chart, c.notes]
    : mode === 'plan' ? [c.overview, c.plan, c.risks]
    : [c.overview, c.review, mode === 'ask' ? c.explain : c.tests];
  return { ...c, examples };
}
