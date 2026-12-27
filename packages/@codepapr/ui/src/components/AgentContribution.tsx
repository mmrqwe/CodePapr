import { useEffect, useState } from 'react';
import { getTranslation, type Lang } from '../utils/i18n';
import {
  loadCheckpointRecords,
  snapshotHeadSha,
  diffSnapshots,
  type CheckpointRecord,
} from '../utils/snapshot';

interface TopFile {
  path: string;
  additions: number;
  deletions: number;
}

interface SessionActivity {
  sessionId: string;
  checkpoints: number;
  firstAt: number;
  lastAt: number;
}

interface ContributionData {
  available: boolean;
  filesChanged: number;
  missingCounts: number;
  additions: number;
  deletions: number;
  topFiles: TopFile[];
  sessions: SessionActivity[];
}

const EMPTY: ContributionData = {
  available: false,
  filesChanged: 0,
  missingCounts: 0,
  additions: 0,
  deletions: 0,
  topFiles: [],
  sessions: [],
};

async function loadContribution(workspacePath: string, isCurrent: () => boolean): Promise<ContributionData> {
  const records = await loadCheckpointRecords(workspacePath);
  if (!isCurrent() || records.length === 0) {
    return EMPTY;
  }

  const sorted = [...records].sort((a, b) => a.createdAt - b.createdAt);
  const fromSha = sorted[0].sha;
  const head = await snapshotHeadSha(workspacePath);
  const toSha = head ?? sorted[sorted.length - 1].sha;

  if (!isCurrent()) return EMPTY;
  const files = fromSha === toSha ? [] : await diffSnapshots(workspacePath, fromSha, toSha);
  if (!isCurrent()) return EMPTY;

  const counted = files.filter(file => !file.lineStatsUnavailable);
  const additions = counted.reduce((sum, f) => sum + f.additions, 0);
  const deletions = counted.reduce((sum, f) => sum + f.deletions, 0);
  const topFiles = counted
    .sort((a, b) => b.additions + b.deletions - (a.additions + a.deletions))
    .slice(0, 8)
    .map((f) => ({ path: f.path, additions: f.additions, deletions: f.deletions }));

  const bySession = new Map<string, CheckpointRecord[]>();
  for (const record of sorted) {
    const list = bySession.get(record.sessionId);
    if (list) list.push(record);
    else bySession.set(record.sessionId, [record]);
  }
  const sessions = [...bySession.entries()]
    .map(([sessionId, recs]) => ({
      sessionId,
      checkpoints: recs.length,
      firstAt: recs[0].createdAt,
      lastAt: recs[recs.length - 1].createdAt,
    }))
    .sort((a, b) => b.lastAt - a.lastAt);

  return {
    available: true, filesChanged: files.length, missingCounts: files.length - counted.length,
    additions, deletions, topFiles, sessions,
  };
}

function formatTimestamp(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fileName(path: string): string {
  return path.split('/').pop() ?? path;
}

interface AgentContributionProps {
  workspacePath: string;
  lang?: Lang;
}

export function AgentContribution({ workspacePath, lang }: AgentContributionProps) {
  const t = getTranslation(lang);
  const [attempt, refresh] = useState(0);
  const [result, setResult] = useState<{ workspacePath: string; attempt: number; data: ContributionData | null }>();
  const current = result?.workspacePath === workspacePath ? result : null;
  const data = current?.data ?? EMPTY;
  const isLoading = !!workspacePath && current?.attempt !== attempt;
  const failed = !isLoading && current?.data === null;

  useEffect(() => {
    if (!workspacePath) return;
    let active = true;
    void Promise.resolve().then(async () => {
      if (!active) return;
      const data = await loadContribution(workspacePath, () => active).catch(() => null);
      if (active) setResult({ workspacePath, attempt, data });
    });
    return () => { active = false; };
  }, [workspacePath, attempt]);

  const net = data.additions - data.deletions;
  const noCounts = data.missingCounts > 0 && data.missingCounts === data.filesChanged;
  const maxChurn = Math.max(...data.topFiles.map((f) => f.additions + f.deletions), 1);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <p className="text-xs font-semibold text-fg-soft">{t.agentContributionTitle}</p>
        <button
          type="button"
          aria-label={`${t.projectStatsRefresh} ${t.agentContributionTitle}`}
          onClick={() => refresh(n => n + 1)}
          disabled={isLoading || !workspacePath}
          className="rounded-lg border border-line px-2.5 py-1 text-[11px] font-medium text-fg-muted transition-colors hover:border-accent-soft hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isLoading ? t.projectStatsLoading : t.projectStatsRefresh}
        </button>
      </div>

      {failed && (
        <div role="alert" className="rounded-xl border border-danger-bg bg-danger-bg px-4 py-3 text-xs text-danger">
          {t.agentContributionFailed}
        </div>
      )}
      {!failed && !data.available && !isLoading && (
        <div className="rounded-xl border border-line bg-base px-4 py-3 text-xs text-fg-muted">
          {t.agentContributionUnavailable}
        </div>
      )}

      {data.available && (
        <>
          {data.missingCounts > 0 && (
            <p role="status" className="text-xs text-warn">
              {noCounts ? t.workspaceGitStatsUnavailable : t.workspaceGitStatsPartial}
            </p>
          )}
          <div className="grid grid-cols-4 gap-3">
            <div className="rounded-xl border border-line bg-base px-3 py-3">
              <div className="text-[11px] text-fg-muted">{t.agentContributionFilesChanged}</div>
              <div className="mt-1 text-lg font-semibold text-fg">{data.filesChanged.toLocaleString()}</div>
            </div>
            <div className="rounded-xl border border-line bg-base px-3 py-3">
              <div className="text-[11px] text-fg-muted">{t.agentContributionAdditions}</div>
              <div className="mt-1 text-lg font-semibold text-green-400">{noCounts ? '—' : '+' + data.additions.toLocaleString()}</div>
            </div>
            <div className="rounded-xl border border-line bg-base px-3 py-3">
              <div className="text-[11px] text-fg-muted">{t.agentContributionDeletions}</div>
              <div className="mt-1 text-lg font-semibold text-danger">{noCounts ? '—' : '−' + data.deletions.toLocaleString()}</div>
            </div>
            <div className="rounded-xl border border-line bg-base px-3 py-3">
              <div className="text-[11px] text-fg-muted">{t.agentContributionNet}</div>
              <div className={`mt-1 text-lg font-semibold ${net >= 0 ? 'text-accent-text' : 'text-danger'}`}>
                {noCounts ? '—' : (net >= 0 ? '+' : '−') + Math.abs(net).toLocaleString()}
              </div>
            </div>
          </div>

          {data.topFiles.length > 0 && (
            <div className="rounded-xl border border-line bg-base p-4">
              <p className="mb-3 text-xs font-semibold text-fg-soft">{t.agentContributionTopFiles}</p>
              <div className="space-y-2">
                {data.topFiles.map((file) => (
                  <div key={file.path} className="flex items-center gap-3">
                    <span className="w-40 flex-shrink-0 truncate text-[11px] text-fg-muted" title={file.path}>
                      {fileName(file.path)}
                    </span>
                    <div className="flex h-4 flex-1 overflow-hidden rounded-md bg-deep">
                      <div className="h-full bg-green-500/70" style={{ width: `${(file.additions / maxChurn) * 100}%` }} />
                      <div className="h-full bg-danger-bg" style={{ width: `${(file.deletions / maxChurn) * 100}%` }} />
                    </div>
                    <span className="w-24 flex-shrink-0 text-right text-[11px] tabular-nums">
                      <span className="text-green-400">+{file.additions}</span>
                      <span className="text-fg-dim"> / </span>
                      <span className="text-danger">−{file.deletions}</span>
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {data.sessions.length > 0 && (
            <div className="rounded-xl border border-line bg-base p-4">
              <p className="mb-3 text-xs font-semibold text-fg-soft">{t.agentContributionSessions}</p>
              <div className="space-y-1.5">
                {data.sessions.slice(0, 10).map((session) => (
                  <div key={session.sessionId} className="flex items-center justify-between text-[11px]">
                    <span className="truncate font-mono text-fg-muted" title={session.sessionId}>
                      {session.sessionId.slice(0, 8)}
                    </span>
                    <span className="flex-shrink-0 text-fg-muted">
                      {session.checkpoints} {t.agentContributionCheckpoints} · {formatTimestamp(session.firstAt)}
                      {session.lastAt !== session.firstAt ? ` → ${formatTimestamp(session.lastAt)}` : ''}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <p className="px-1 text-[10px] leading-relaxed text-fg-dim">{t.agentContributionNote}</p>
        </>
      )}
    </div>
  );
}
