import { useEffect, useRef, useState } from 'react';
import { errorMessage } from '@codepapr/common';
import {
  CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT,
  CHARACTER_ACTIVITY_MAX_OBJECTIVE_LENGTH,
  DEFAULT_CHARACTER_ACTIVITY_INTERVAL_MINUTES,
  MAX_CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT,
  MAX_CHARACTER_ACTIVITY_INTERVAL_MINUTES,
  MIN_CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT,
  MIN_CHARACTER_ACTIVITY_INTERVAL_MINUTES,
  useCharacterActivityStore,
} from '../store/characterActivityStore';
import { getTranslation, type Lang } from '../utils/i18n';

type ActivityAction = 'save' | 'start' | 'pause' | 'run' | 'clear' | 'forget';

const fieldClass = 'w-full rounded-xl border border-line bg-base px-3 py-2 text-sm text-fg focus:border-accent-soft focus:outline-none disabled:opacity-50';
const buttonClass = 'rounded-xl border border-line px-3 py-2 text-xs font-medium text-fg transition-colors hover:border-accent disabled:opacity-50';

const journalCopy = {
  en: { actions: 'Actions taken', search: 'Searched', read: 'Read page', results: 'results', model: 'Model', calls: 'calls',
    usage: 'Tokens', input: 'input', output: 'output', duration: 'Duration', automatic: 'Chosen by the character', unknownUsage: 'Usage unavailable',
    unsaved: 'Unsaved changes', saving: 'Saving activity settings…', task: 'This run', outcome: 'Outcome',
    choosing: 'Choosing a task', reporting: 'Reviewing results', active: { search: 'Searching', read: 'Reading page' },
    memories: 'Character memories', interest: 'Interest', forget: 'Forget topic', forgetConfirm: 'Forget this topic and its findings?',
    chat: 'The character can share a new finding in its bound conversation.',
    stop: { allowance: 'Insufficient daily tokens', paused: 'Paused by the user', timeout: 'Request timed out',
      'authorization-changed': 'Activity authorization changed', interrupted: 'Run interrupted' } },
  'zh-CN': { actions: '实际操作', search: '搜索', read: '读取网页', results: '条结果', model: '模型', calls: '次调用',
    usage: '令牌', input: '输入', output: '输出', duration: '耗时', automatic: '由角色自行决定', unknownUsage: '服务未返回用量',
    unsaved: '有未保存的更改', saving: '正在保存活动设置…', task: '本轮任务', outcome: '本轮结果',
    choosing: '正在确定本轮任务', reporting: '正在整理结果', active: { search: '正在搜索', read: '正在读取网页' },
    memories: '角色记忆', interest: '持续兴趣', forget: '忘记话题', forgetConfirm: '忘记这个话题及其相关发现？',
    chat: '有值得分享的新发现时，角色可以在绑定的会话里主动开口。',
    stop: { allowance: '当日剩余令牌不足', paused: '用户暂停', timeout: '单次请求超时',
      'authorization-changed': '活动授权已变更', interrupted: '本轮中断' } },
  'zh-TW': { actions: '實際操作', search: '搜尋', read: '讀取網頁', results: '筆結果', model: '模型', calls: '次呼叫',
    usage: '權杖', input: '輸入', output: '輸出', duration: '耗時', automatic: '由角色自行決定', unknownUsage: '服務未回傳用量',
    unsaved: '有尚未儲存的變更', saving: '正在儲存活動設定…', task: '本輪任務', outcome: '本輪結果',
    choosing: '正在決定本輪任務', reporting: '正在整理結果', active: { search: '正在搜尋', read: '正在讀取網頁' },
    memories: '角色記憶', interest: '持續興趣', forget: '忘記話題', forgetConfirm: '忘記這個話題及其相關發現？',
    chat: '有值得分享的新發現時，角色可以在綁定的對話裡主動開口。',
    stop: { allowance: '當日剩餘權杖不足', paused: '使用者暫停', timeout: '單次請求逾時',
      'authorization-changed': '活動授權已變更', interrupted: '本輪中斷' } },
};

function publicSourceUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

export function CharacterActivityPanel({ characterId, lang, onDirtyChange }: {
  characterId: string;
  lang?: Lang;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const t = getTranslation(lang);
  const journal = journalCopy[lang ?? 'zh-CN'];
  const activity = useCharacterActivityStore((state) => state.activities[characterId]);
  const liveRun = useCharacterActivityStore((state) => state.liveRun);
  const loaded = useCharacterActivityStore((state) => state.loaded);
  const storeError = useCharacterActivityStore((state) => state.error);
  const configure = useCharacterActivityStore((state) => state.configure);
  const start = useCharacterActivityStore((state) => state.start);
  const pause = useCharacterActivityStore((state) => state.pause);
  const runNow = useCharacterActivityStore((state) => state.runNow);
  const clearHistory = useCharacterActivityStore((state) => state.clearHistory);
  const forgetMemory = useCharacterActivityStore((state) => state.forgetMemory);
  const [draft, setDraft] = useState<{ objective?: string; interval?: string; tokenLimit?: string; allowWeb?: boolean }>({});
  const [pending, setPending] = useState<ActivityAction | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [cleared, setCleared] = useState(false);
  const actionSequence = useRef(0);
  const journalHeading = useRef<HTMLHeadingElement>(null);

  const storedObjective = activity?.objective ?? '';
  const storedInterval = activity?.intervalMinutes ?? DEFAULT_CHARACTER_ACTIVITY_INTERVAL_MINUTES;
  const storedTokenLimit = activity?.budget.limitTokens ?? CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT;
  const storedAllowWeb = activity?.allowWeb ?? false;
  const objective = draft.objective ?? storedObjective;
  const interval = draft.interval ?? String(storedInterval);
  const intervalMinutes = Number(interval);
  const tokenLimit = draft.tokenLimit ?? String(storedTokenLimit);
  const dailyTokenLimit = Number(tokenLimit);
  const allowWeb = draft.allowWeb ?? storedAllowWeb;
  const validTokenLimit = /^\d+$/.test(tokenLimit) && Number.isSafeInteger(dailyTokenLimit)
    && dailyTokenLimit >= MIN_CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT
    && dailyTokenLimit <= MAX_CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT;
  const valid = validTokenLimit && Number.isInteger(intervalMinutes)
    && intervalMinutes >= MIN_CHARACTER_ACTIVITY_INTERVAL_MINUTES
    && intervalMinutes <= MAX_CHARACTER_ACTIVITY_INTERVAL_MINUTES;
  const dirty = objective !== storedObjective || intervalMinutes !== storedInterval
    || dailyTokenLimit !== storedTokenLimit || allowWeb !== storedAllowWeb;
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);
  const enabled = activity?.enabled === true;
  const status = activity?.status ?? 'paused';
  const running = status === 'running';
  const currentStatus = !enabled ? 'paused'
    : running || status === 'budget-exhausted' ? status
    : activity?.nextRunAt != null ? 'scheduled' : status;
  const savedError = actionError ?? storeError;
  const logs = [...(activity?.logs ?? [])].sort((a, b) => b.startedAt - a.startedAt);
  const hasHistory = logs.some((entry) => entry.status !== 'running') || Boolean(activity?.summary || activity?.followUp);
  const statusText: Record<string, string> = {
    paused: t.characterActivityPausedStatus,
    scheduled: t.characterActivityScheduledStatus,
    running: t.characterActivityRunningStatus,
    succeeded: t.characterActivitySucceededStatus,
    resting: t.characterActivityRestingStatus,
    failed: t.characterActivityFailedStatus,
    interrupted: t.characterActivityInterruptedStatus,
    'budget-exhausted': t.characterActivityBudgetStatus,
  };
  const number = new Intl.NumberFormat(lang ?? 'zh-CN');
  const seconds = new Intl.NumberFormat(lang ?? 'zh-CN', { style: 'unit', unit: 'second', maximumFractionDigits: 1 });
  const date = new Intl.DateTimeFormat(lang ?? 'zh-CN', { dateStyle: 'short', timeStyle: 'short' });
  const displayTime = (timestamp?: number | null) => timestamp != null && Number.isFinite(timestamp) ? date.format(timestamp) : '—';

  async function applyDraft(): Promise<void> {
    if (!activity || dirty) {
      await configure(characterId, { objective, intervalMinutes, dailyTokenLimit, allowWeb });
      setDraft({});
    }
  }

  async function perform(action: ActivityAction, execute: () => Promise<void>): Promise<void> {
    const sequence = ++actionSequence.current;
    setPending(action);
    setCleared(false);
    setActionError(null);
    try {
      await execute();
      if (actionSequence.current === sequence && action === 'clear') setCleared(true);
    } catch (error) {
      if (actionSequence.current === sequence) setActionError(errorMessage(error));
    } finally {
      if (actionSequence.current === sequence) setPending(null);
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-sm leading-relaxed text-fg-muted">{t.characterActivityScope} {journal.chat}</p>
      {savedError && <p role="alert" className="rounded-xl border border-danger-bg px-3 py-2 text-sm text-danger">{savedError}</p>}
      {!loaded && !savedError && <p role="status" className="text-sm text-fg-muted">{t.characterActivityLoading}</p>}
      {loaded && (
        <>
          <dl aria-live="polite" className="grid gap-4 rounded-xl border border-line bg-base p-4 text-sm sm:grid-cols-2 lg:grid-cols-5">
            <div><dt className="text-xs text-fg-muted">{t.characterActivityCurrent}</dt><dd className="mt-1 text-fg">{statusText[currentStatus] ?? currentStatus}</dd></div>
            <div><dt className="text-xs text-fg-muted">{t.characterActivityNext}</dt><dd className="mt-1 text-fg">{enabled ? displayTime(activity?.nextRunAt) : '—'}</dd></div>
            <div><dt className="text-xs text-fg-muted">{t.characterActivityLast}</dt><dd className="mt-1 text-fg">{displayTime(activity?.lastRunAt)}</dd></div>
            <div>
              <dt className="text-xs text-fg-muted">{t.characterActivityBudget}</dt>
              <dd className="mt-1 break-all tabular-nums text-fg">{number.format(activity?.budget.usedTokens ?? 0)}</dd>
            </div>
            <div>
              <dt className="text-xs text-fg-muted">{t.characterActivityDailyTokenLimit}</dt>
              <dd className="mt-1 break-all tabular-nums text-fg">{number.format(storedTokenLimit)}</dd>
            </div>
          </dl>

          <div className="grid gap-3 rounded-xl border border-line bg-base p-4">
            <label className="space-y-1.5 text-xs text-fg-soft">
              <span className="block font-medium">{t.characterActivityObjective}</span>
              <textarea value={objective} rows={3} maxLength={CHARACTER_ACTIVITY_MAX_OBJECTIVE_LENGTH}
                disabled={pending !== null} placeholder={t.characterActivityObjectiveHint}
                className={fieldClass} onChange={(event) => setDraft({ ...draft, objective: event.target.value })} />
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1.5 text-xs text-fg-soft">
                <span className="block font-medium">{t.characterActivityInterval}</span>
                <input type="number" min={MIN_CHARACTER_ACTIVITY_INTERVAL_MINUTES} max={MAX_CHARACTER_ACTIVITY_INTERVAL_MINUTES}
                  step={1} value={interval}
                  disabled={pending !== null} className={`${fieldClass} max-w-40`}
                  onChange={(event) => setDraft({ ...draft, interval: event.target.value })} />
              </label>
              <label className="space-y-1.5 text-xs text-fg-soft">
                <span className="block font-medium">{t.characterActivityDailyTokenLimit}</span>
                <input type="number" inputMode="numeric" min={MIN_CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT} max={MAX_CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT}
                  step={1} value={tokenLimit} aria-invalid={!validTokenLimit || undefined}
                  disabled={pending !== null} className={`${fieldClass} max-w-48`}
                  onChange={(event) => setDraft({ ...draft, tokenLimit: event.target.value })} />
              </label>
            </div>
            <label className="flex items-center gap-2 text-sm text-fg-soft">
              <input type="checkbox" checked={allowWeb} disabled={pending !== null}
                onChange={(event) => setDraft({ ...draft, allowWeb: event.target.checked })} />
              {t.characterActivityWeb}
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className={buttonClass} disabled={(!dirty && Boolean(activity)) || !valid || pending !== null}
                onClick={() => void perform('save', applyDraft)}>{t.characterActivitySave}</button>
              {enabled ? (
                <button type="button" className={buttonClass} disabled={pending !== null && pending !== 'run'}
                  onClick={() => void perform('pause', () => pause(characterId))}>{t.characterActivityPause}</button>
              ) : (
                <button type="button" className={`${buttonClass} border-accent-soft text-accent-text`} disabled={!valid || pending !== null}
                  onClick={() => void perform('start', async () => { await applyDraft(); await start(characterId); })}>
                  {t.characterActivityEnable}
                </button>
              )}
              <button type="button" className={buttonClass} disabled={!enabled || !valid || running || pending !== null || status === 'budget-exhausted'}
                onClick={() => void perform('run', async () => { await applyDraft(); await runNow(characterId); })}>
                {t.characterActivityRun}
              </button>
              <span role="status" className={`text-xs ${activity && !dirty ? 'text-ok' : 'text-fg-muted'}`}>
                {pending === 'save' ? journal.saving : dirty ? journal.unsaved : activity ? t.characterActivitySaved : null}
              </span>
            </div>
          </div>

          {activity?.memories?.length ? (
            <section className="space-y-2 rounded-xl border border-line bg-base p-4">
              <h3 className="text-sm font-semibold text-fg">{journal.memories}</h3>
              {activity.memories.map((memory) => (
                <details key={memory.id} className="rounded-lg border border-line px-3 py-2">
                  <summary className="cursor-pointer break-words text-sm font-medium text-fg-soft">{memory.topic}</summary>
                  {memory.interest && <p className="mt-2 text-sm text-fg">{journal.interest} · {memory.interest}</p>}
                  <ul className="mt-2 space-y-2 text-sm text-fg">
                    {memory.findings.map((finding) => (
                      <li key={`${finding.recordedAt}-${finding.text}`}>
                        <p className="whitespace-pre-wrap break-words">{finding.text}</p>
                        <small className="text-fg-muted">{displayTime(finding.recordedAt)}</small>
                        {finding.sources.map((source) => {
                          const href = publicSourceUrl(source.url);
                          return href && <a key={href} href={href} target="_blank" rel="noreferrer noopener"
                            className="ml-2 break-all text-xs text-accent-text hover:underline">{source.title ?? href}</a>;
                        })}
                      </li>
                    ))}
                  </ul>
                  {memory.nextStep && <p className="mt-2 text-xs text-fg-muted">{t.characterActivityFollowUp} · {memory.nextStep}</p>}
                  <button type="button" className="mt-2 text-xs text-fg-muted hover:text-danger disabled:opacity-50"
                    disabled={pending !== null} onClick={() => {
                      if (window.confirm(journal.forgetConfirm)) void perform('forget', () => forgetMemory(characterId, memory.id));
                    }}>{journal.forget}</button>
                </details>
              ))}
            </section>
          ) : null}

          <section className="space-y-2 rounded-xl border border-line bg-base p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 ref={journalHeading} tabIndex={-1} className="text-sm font-semibold text-fg">{t.characterActivityJournal}</h3>
              {hasHistory && (
                <button type="button" disabled={running || pending !== null}
                  className="rounded-lg px-2 py-1 text-xs text-fg-muted hover:text-danger focus-visible:outline focus-visible:outline-accent disabled:opacity-50"
                  onClick={() => {
                    if (!window.confirm(t.characterActivityClearConfirm)) return;
                    void perform('clear', async () => {
                      await clearHistory(characterId);
                      journalHeading.current?.focus();
                    });
                  }}>
                  {t.characterActivityClear}
                </button>
              )}
            </div>
            {cleared && <p role="status" className="text-xs text-ok">{t.characterActivityCleared}</p>}
            {logs.length === 0 && <p className="text-sm text-fg-muted">{activity?.summary || t.characterActivityEmpty}</p>}
            {logs.map((saved, index) => {
              const live = saved.status === 'running' && liveRun?.id === saved.id ? liveRun : undefined;
              const entry = live ? { ...saved, ...live } : saved;
              const firstAction = entry.steps?.find((step) => step.target);
              const task = entry.task || (firstAction?.target ? `${journal[firstAction.kind]} · ${firstAction.target}` : '');
              return (
                <details key={entry.id} open={index === 0 || undefined} className="rounded-lg border border-line px-3 py-2">
                  <summary className="cursor-pointer break-words text-sm font-medium text-fg-soft">
                    {task && <span>{task}</span>}
                    <span className={task ? 'mt-1 block text-xs font-normal text-fg-muted' : undefined}>
                      {displayTime(entry.startedAt)} · {statusText[entry.status] ?? entry.status} · {entry.trigger === 'manual' ? t.characterActivityManual : t.characterActivityScheduled}
                    </span>
                  </summary>
                  {entry.status === 'running' && <p role="status" className="mt-2 break-words text-sm text-fg">
                    {journal.task} · {live?.activeStep
                      ? `${journal.active[live.activeStep.kind]}${live.activeStep.target ? ` · ${live.activeStep.target}` : ''}`
                      : entry.steps?.length ? journal.reporting : journal.choosing}
                  </p>}
                  {entry.summary && <div className="mt-2 text-sm text-fg">
                    <p className="text-xs font-medium text-fg-muted">{journal.outcome}</p>
                    <p className="select-text whitespace-pre-wrap break-words">{entry.summary}</p>
                  </div>}
                  {entry.error && <p className="mt-2 select-text whitespace-pre-wrap break-words text-sm text-danger">{entry.error}</p>}
                  {entry.stopReason && <p className="mt-2 text-xs text-fg-muted">{journal.stop[entry.stopReason]}</p>}
                  <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs text-fg-muted">
                    {(entry.objective || entry.modelCalls !== undefined) && <>
                      <dt>{t.characterActivityObjective}</dt><dd className="break-words">{entry.objective || journal.automatic}</dd>
                    </>}
                    {entry.model && <><dt>{journal.model}</dt><dd className="break-words">{entry.model}
                      {entry.modelCalls === undefined ? '' : ` · ${number.format(entry.modelCalls)} ${journal.calls}`}</dd></>}
                    {entry.finishedAt !== null && <><dt>{journal.duration}</dt>
                      <dd>{seconds.format(Math.max(0, entry.finishedAt - entry.startedAt) / 1_000)}</dd></>}
                    {entry.inputTokens !== undefined && entry.outputTokens !== undefined ? <>
                      <dt>{journal.usage}</dt><dd>{journal.input} {number.format(entry.inputTokens)} · {journal.output} {number.format(entry.outputTokens)}</dd>
                    </> : Boolean(entry.modelCalls) && <><dt>{journal.usage}</dt><dd>{journal.unknownUsage}</dd></>}
                  </dl>
                  {entry.steps?.length ? <div className="mt-2 text-xs text-fg-muted">
                    <p className="font-medium">{journal.actions}</p>
                    <ul className="mt-1 space-y-1">
                      {entry.steps.map((step, stepIndex) => (
                        <li key={`${entry.id}-${stepIndex}`} className="break-words">
                          {journal[step.kind]}{step.target ? ` · ${step.target}` : ''} · {statusText[step.status]}
                          {step.resultCount === undefined ? '' : ` · ${number.format(step.resultCount)} ${journal.results}`}
                        </li>
                      ))}
                    </ul>
                  </div> : null}
                  {entry.followUp && (
                    <div className="mt-2 text-xs text-fg-muted">
                      <p className="font-medium">{t.characterActivityFollowUp}</p>
                      <p className="select-text whitespace-pre-wrap break-words">{entry.followUp}</p>
                    </div>
                  )}
                  {entry.sources?.length ? (
                    <div className="mt-2 text-xs text-fg-muted">
                      <p className="font-medium">{t.characterActivitySources}</p>
                      <ul className="mt-1 space-y-1">
                        {entry.sources.map((source) => {
                          const href = publicSourceUrl(source.url);
                          return href && <li key={href}><a href={href} target="_blank" rel="noreferrer noopener" className="break-all text-accent-text hover:underline">{source.title ?? href}</a></li>;
                        })}
                      </ul>
                    </div>
                  ) : null}
                </details>
              );
            })}
          </section>
        </>
      )}
    </div>
  );
}
