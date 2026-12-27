import type { ContextStage, IContextMessageView, IContextSnapshot } from '@codepapr/types';
import type { getTranslation } from '../../utils/i18n';

export type ContextLabels = ReturnType<typeof getTranslation>;

export type RowCat = 'user' | 'model' | 'tool';

export interface TimelineRow {
  key: string;
  cat: RowCat;
  role: IContextMessageView['role'] | 'tools';
  stage: ContextStage;
  content: string;
  tokens: number;
  reasoningTokens: number;
  reasoningContent?: string;
  toolName?: string;
  toolCallNames?: string[];
  timestamp?: number;
  durationMs?: number;
  offset: number;
}

/** 三类泳道的主题色（rgb 三元组来自 index.css 的 --gantt-* 变量） */
function catVar(cat: RowCat): string {
  return cat === 'user' ? '--gantt-user' : cat === 'model' ? '--gantt-body' : '--gantt-tool';
}

export function catColor(cat: RowCat, alpha = 1): string {
  return alpha >= 1 ? `rgb(var(${catVar(cat)}))` : `rgba(var(${catVar(cat)}), ${alpha})`;
}

export function formatTokens(value: number): string {
  return `~${value.toLocaleString()}`;
}

export function formatClock(ts?: number): string {
  if (!ts) return '';
  const date = new Date(ts);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}:${String(date.getSeconds()).padStart(2, '0')}`;
}

export function formatMs(ms?: number): string {
  if (!ms || ms <= 0) return '';
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)}m`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

const CONTEXT_ROW_PREVIEW_MAX = 96;

/** 折叠行预览：最终回复显示正文首行；带工具的助手显示工具名 + 正文。 */
export function previewContextRow(row: {
  content: string;
  toolCallNames?: string[];
}, toolsLabel = '工具'): string {
  const snippet = row.content.replace(/\s+/g, ' ').trim().slice(0, CONTEXT_ROW_PREVIEW_MAX);
  if (row.toolCallNames && row.toolCallNames.length > 0) {
    const tools = `${toolsLabel}: ${row.toolCallNames.join(', ')}`;
    return snippet ? `${tools} · ${snippet}` : tools;
  }
  return snippet;
}

/** 真实时间戳判定：注入消息（session-bootstrap 等）用哨兵值 timestamp=1，
 *  若参与耗时域会把时间轴拉回 1970 年，必须排除。 */
export function isRealTimestamp(ts?: number): ts is number {
  return typeof ts === 'number' && ts > 1_000_000_000_000;
}

export function contextStages(t: ContextLabels): Record<ContextStage, string> {
  return {
    'stable-prefix': t.stageStablePrefix,
    'session-state': t.stageSessionState,
    conversation: t.stageConversation,
  };
}

export function contextText(snapshot: IContextSnapshot, t: ContextLabels): string {
  const stageLabels = contextStages(t);
  const parts: string[] = [];
  if (snapshot.toolDefinitions && snapshot.toolDefinitions.length > 0) {
    parts.push(
      `[${stageLabels['stable-prefix']} · ${t.toolsEstimate}]\n` +
      snapshot.toolDefinitions.map((td) => `${td.name}: ${td.description}\n${JSON.stringify(td.parameters, null, 2)}`).join('\n\n')
    );
  } else if (snapshot.toolNames.length > 0) {
    parts.push(
      `[${stageLabels['stable-prefix']} · ${t.toolsEstimate}]\n${snapshot.toolNames.join(', ')}`
    );
  }
  for (const message of snapshot.messages) {
    const header = `[${stageLabels[message.stage]} · ${message.role}]`;
    parts.push(`${header}\n${message.content}`);
  }
  return parts.join('\n\n');
}

export function timelineRows(snapshot: IContextSnapshot): TimelineRow[] {
  const built: TimelineRow[] = [];
  let offset = 0;
  if (snapshot.toolNames.length > 0 && snapshot.toolsTokenEstimate > 0) {
    built.push({
      key: 'tools',
      cat: 'user',
      role: 'tools',
      stage: 'stable-prefix',
      content: '',
      tokens: snapshot.toolsTokenEstimate,
      reasoningTokens: 0,
      offset,
    });
    offset += snapshot.toolsTokenEstimate;
  }
  for (let index = 0; index < snapshot.messages.length; index += 1) {
    const message = snapshot.messages[index];
    // 分类按 stage 权威判定：稳定前缀（system/工具/few-shot）与会话状态
    // （引导注入，role 是 assistant）都是「发送给模型的内容」，属于用户输入；
    // 对话历史里 UI 注入的 assistant（mode-switch/carry-forward）同样归用户
    // 输入；只有真正的模型生成才归模型输出。
    const cat: RowCat =
      message.stage === 'conversation'
        ? message.role === 'tool'
          ? 'tool'
          : message.role === 'assistant' && !message.uiInjected
            ? 'model'
            : 'user'
        : 'user';
    built.push({
      key: `msg-${index}`,
      cat,
      role: message.role,
      stage: message.stage,
      content: message.content,
      tokens: message.estimatedTokens,
      reasoningTokens: message.reasoningTokens ?? 0,
      reasoningContent: message.reasoningContent,
      toolName: message.toolName,
      toolCallNames: message.toolCallNames,
      timestamp: message.timestamp,
      durationMs: message.durationMs,
      offset,
    });
    offset += message.estimatedTokens + (message.reasoningTokens ?? 0);
  }
  return built;
}
