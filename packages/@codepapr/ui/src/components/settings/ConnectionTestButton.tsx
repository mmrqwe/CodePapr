import { useConnectionCheck } from './useConnectionCheck';
import type { ConnectionProfile } from './connectionPrivacy';

export interface ConnectionTestLabels {
  idle: string;
  connecting: string;
  success: string;
  failedPrefix: string;
  timeout: string;
}

/** 连接测试按钮：自带 connecting/success/error 状态与结果提示，
 *  供主 LLM / 快速 LLM / mentor 设置复用。 */
export function ConnectionTestButton({
  onTest,
  labels,
  target,
  targetName,
}: {
  onTest: (signal: AbortSignal) => Promise<void>;
  labels: ConnectionTestLabels;
  target?: ConnectionProfile;
  targetName?: string;
}) {
  const { check, pending, run } = useConnectionCheck(target, onTest, labels.timeout);
  const message = check?.status === 'success' ? labels.success
    : check?.status === 'error' ? `${labels.failedPrefix}: ${check.message}` : '';

  return (
    <div className="min-w-0 [overflow-wrap:anywhere]">
      <button
        type="button"
        aria-label={targetName ? `${pending ? labels.connecting : labels.idle} · ${targetName}` : undefined}
        aria-busy={pending}
        onClick={run}
        aria-disabled={pending}
        className="rounded-xl border border-accent-soft px-4 py-2 text-xs font-medium text-accent-text transition-colors hover:border-accent hover:bg-accent-soft aria-disabled:cursor-not-allowed aria-disabled:opacity-50 disabled:opacity-50"
      >
        {pending ? (
          <span className="inline-flex items-center gap-2">
            <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-accent border-t-transparent" />
            {labels.connecting}
          </span>
        ) : (
          labels.idle
        )}
      </button>
      {message && (
        <div
          role={check?.status === 'error' ? 'alert' : 'status'}
          className={`mt-2 rounded-lg px-3 py-2 text-xs leading-relaxed ${
            check?.status === 'success'
              ? 'border border-ok-bg bg-ok-bg text-ok'
              : 'border border-danger-bg bg-danger-bg text-danger'
          }`}
        >
          {message}
        </div>
      )}
    </div>
  );
}
