import { memo, useEffect, useState } from 'react';
import type { UIMessage, UIToolInvocation } from '../../store/agentStore';
import { useAgentStore } from '../../store/agentStore';
import { getTranslation } from '../../utils/i18n';
import type { Lang } from './utils';
import { getToolInvocationSummary } from './toolSummary';
import { buildDiffCards, ToolPathLink } from './DiffCard';

type SubagentInvocation = NonNullable<UIToolInvocation['subagentToolInvocations']>[number];

/**
 * 子代理单次内部工具调用：摘要（websearch 查询 / webfetch URL / 文件路径等）
 * 常显，原始输出默认收起。旧会话没有 subagentToolInvocations 时由
 * SubagentToolCalls 回退到 task output 里的 steps 名称列表。
 */
function SubagentToolCallRow({
  invocation,
  lang,
  onOpenWorkspacePath,
}: {
  invocation: SubagentInvocation;
  lang: Lang;
  onOpenWorkspacePath?: (path: string) => void;
}) {
  const t = getTranslation(lang);
  const [outputOpen, setOutputOpen] = useState(false);
  const isFailed = invocation.status === 'error';
  const summary = getToolInvocationSummary(invocation, lang);
  const hasOutput = typeof invocation.output === 'string' && invocation.output.length > 0;

  return (
    <div data-subagent-tool-call={invocation.name} className="py-1 text-[11px] text-fg-soft">
      <div className="flex items-start gap-2">
        <span className={`mt-0.5 h-1.5 w-1.5 flex-shrink-0 rounded-full ${isFailed ? 'bg-danger' : 'bg-ok'}`} />
        <ToolPathLink
          summary={summary}
          args={invocation.arguments ?? {}}
          onOpenWorkspacePath={onOpenWorkspacePath}
        />
        {hasOutput && (
          <button
            type="button"
            aria-expanded={outputOpen}
            onClick={() => setOutputOpen((current) => !current)}
            className="flex-shrink-0 text-[10px] text-fg-muted transition-colors hover:text-fg"
          >
            {outputOpen ? t.collapse : t.expand}
          </button>
        )}
        <span className={`flex-shrink-0 text-[10px] ${isFailed ? 'text-danger' : 'text-ok'}`}>
          {isFailed ? t.toolFailed : t.toolCompleted}
        </span>
      </div>
      {typeof invocation.error === 'string' && invocation.error && (
        <div className="mt-1 ml-3.5 text-[10px] text-danger">{invocation.error}</div>
      )}
      {outputOpen && hasOutput && (
        <div className="mt-1 ml-3.5 max-h-24 overflow-y-auto rounded border border-line bg-deep px-2 py-1 font-mono text-[10px] leading-relaxed text-fg-muted whitespace-pre-wrap">
          {invocation.output}
        </div>
      )}
    </div>
  );
}

function SubagentToolCalls({
  tool,
  lang,
  onOpenWorkspacePath,
}: {
  tool: UIToolInvocation;
  lang: Lang;
  onOpenWorkspacePath?: (path: string) => void;
}) {
  const subCalls = Array.isArray(tool.subagentToolInvocations)
    ? tool.subagentToolInvocations.filter(call => call && typeof call.name === 'string')
    : [];
  if (subCalls.length > 0) {
    return (
      <div
        className="mt-1.5 ml-3.5 divide-y divide-line border-l border-line pl-3"
        data-subagent-tool-calls={subCalls.length}
      >
        {subCalls.map((invocation) => (
          <SubagentToolCallRow
            key={invocation.id}
            invocation={invocation}
            lang={lang}
            onOpenWorkspacePath={onOpenWorkspacePath}
          />
        ))}
      </div>
    );
  }

  if (!tool.output) return null;
  try {
    const result = JSON.parse(tool.output);
    if (!result || !Array.isArray(result.steps) || result.steps.length === 0) {
      return null;
    }
    return (
      <div className="mt-1.5 ml-3.5 space-y-0.5 border-l border-line pl-3">
        {result.steps.map((step: { name: string; status: string; summary: string }, i: number) => step && typeof step.name === 'string' && (
          <div key={i} className="flex items-center gap-1.5 text-[10px]">
            <span className={step.status === 'error' ? 'text-danger' : 'text-ok'}>{step.status === 'error' ? '✗' : '✓'}</span>
            <span className="text-fg-muted">{step.name}</span>
            {typeof step.summary === 'string' && step.summary && <span className="truncate text-fg-dim">· {step.summary}</span>}
          </div>
        ))}
      </div>
    );
  } catch {
    return null;
  }
}

export function ToolInvocationsPanel({
  msg,
  lang,
  onOpenWorkspacePath,
}: {
  msg: UIMessage;
  lang: Lang;
  onOpenWorkspacePath?: (path: string) => void;
}) {
  const t = getTranslation(lang);
  const bordered = useAgentStore((state) => state.settings.chatBordersEnabled);
  const toolInvocations = Array.isArray(msg.toolInvocations)
    ? msg.toolInvocations.filter(tool => tool && typeof tool.name === 'string')
    : [];
  const anyRunning = toolInvocations.length > 0 && (Boolean(msg.isStreaming) || toolInvocations.some(tool => tool.status === 'running'));
  const failed = toolInvocations.some(tool => tool.status === 'error');
  const cancelled = toolInvocations.some(tool => tool.status === 'cancelled');
  const [isOpen, setIsOpen] = useState(anyRunning);

  // 只在消息或执行状态变化时切换。进度事件会反复替换数组，不能覆盖用户的手动选择。
  useEffect(() => { setIsOpen(anyRunning); }, [msg.id, anyRunning]);

  if (toolInvocations.length === 0) {
    return null;
  }

  const first = toolInvocations[0];
  const rest = toolInvocations.length - 1;
  const firstSummary = anyRunning ? '' : getToolInvocationSummary(first, lang);

  return (
    <div
      className={`mb-3 overflow-hidden ${bordered ? 'rounded-xl border border-ok-bg bg-base/60' : ''}`}
      data-tool-panel-state={isOpen ? 'open' : 'closed'}
    >
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => setIsOpen((current) => !current)}
        className={`flex w-full items-center justify-between gap-3 px-3.5 py-2 text-left ${bordered && isOpen ? 'border-b border-ok-bg' : ''}`}
      >
        <div className="min-w-0 flex-1">
          {anyRunning ? (
            <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-ok">
              <span>{t.toolCalls}</span>
              <span className="rounded-full border border-slate-600/60 px-2 py-0.5 text-[10px] text-fg-soft">
                {toolInvocations.length}
              </span>
            </div>
          ) : (
            <span className="block truncate text-[11px] text-fg-muted">
              <span className={`font-mono ${failed ? 'text-danger' : cancelled ? 'text-fg-muted' : 'text-ok'}`}>{first.name}</span>
              {firstSummary !== first.name && <> · {firstSummary}</>}{rest > 0 ? ` · ... +${rest}` : ''}
            </span>
          )}
        </div>
        {failed && <span className="shrink-0 text-[11px] text-danger">{t.toolFailed}</span>}
        {cancelled && <span className="shrink-0 text-[11px] text-fg-muted">{t.toolCancelled}</span>}
        <span className="shrink-0 text-[11px] text-fg-muted">{isOpen ? t.collapse : t.expand}</span>
      </button>
      {isOpen && (
        <div className="max-h-64 divide-y divide-line overflow-y-auto">
          {toolInvocations.map(tool => (
            <ToolRow key={tool.id} tool={tool} lang={lang} onOpenWorkspacePath={onOpenWorkspacePath} />
          ))}
        </div>
      )}
    </div>
  );
}

// 同一轮后续进度只替换正在变化的调用对象，已完成的补丁无需重解析和重绘。
const ToolRow = memo(function ToolRow({ tool, lang, onOpenWorkspacePath }: {
  tool: UIToolInvocation;
  lang: Lang;
  onOpenWorkspacePath?: (path: string) => void;
}) {
  const t = getTranslation(lang);
  const isRunning = tool.status === 'running';
  const isFailed = tool.status === 'error';
  const isCancelled = tool.status === 'cancelled';
  const summary = getToolInvocationSummary(tool, lang);
  const diffCards = buildDiffCards(tool, lang);
  const args = tool.arguments ?? {};

  return (
    <div className="px-3.5 py-2 text-[11px] text-fg-soft">
      <div className="flex items-start gap-2">
        <span className={`mt-0.5 h-1.5 w-1.5 flex-shrink-0 rounded-full ${
          isRunning
            ? 'bg-warn animate-pulse'
            : isFailed
              ? 'bg-danger'
              : isCancelled
                ? 'bg-slate-500'
                : 'bg-ok'
        }`} />
        <ToolPathLink summary={summary} args={args} onOpenWorkspacePath={onOpenWorkspacePath} />
        <span className={`flex-shrink-0 text-[10px] ${
          isRunning
            ? 'text-warn'
            : isFailed
              ? 'text-danger'
              : isCancelled
                ? 'text-fg-muted'
                : 'text-ok'
        }`}>
          {isRunning
            ? t.toolRunning
            : isFailed
              ? t.toolFailed
              : isCancelled
                ? t.toolCancelled
                : t.toolCompleted}
        </span>
      </div>
      {diffCards}
      {!diffCards && tool.name === 'task' && (
        <SubagentToolCalls
          tool={tool}
          lang={lang}
          onOpenWorkspacePath={onOpenWorkspacePath}
        />
      )}
      {typeof tool.error === 'string' && tool.error && (
        <div className="mt-1 ml-3.5 text-[10px] text-danger">{tool.error}</div>
      )}
      {typeof tool.output === 'string' && tool.output && !diffCards && tool.name !== 'task' && (
        <div className="mt-1 ml-3.5 max-h-24 overflow-y-auto rounded border border-line bg-deep px-2 py-1 font-mono text-[10px] leading-relaxed text-fg-muted whitespace-pre-wrap">
          {tool.output}
        </div>
      )}
    </div>
  );
});
