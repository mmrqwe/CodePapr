import type { UIMessage } from '../store/agentStore';

export type MsgScope = 'all' | 'user' | 'assistant';
type Match = { index: number; length: number };
type Find = (text: string) => Match | undefined;
interface Snippet { before: string; match: string; after: string }
export interface MsgResult {
  id: string;
  role: UIMessage['role'];
  timestamp: number;
  roundIndex: number;
  snippet: Snippet;
}

export function literalSearch(query: string): Find {
  if (!query) return () => undefined;
  // 超长粘贴内容会超过 WebView 的正则编译上限。只在这条路径使用字符串查找。
  if (query.length > 4096) {
    const lower = query.toLowerCase();
    return (text) => {
      const folded = text.toLowerCase();
      const index = folded.indexOf(lower);
      if (index < 0) return;
      if (folded.length === text.length) return { index, length: lower.length };
      // 个别字符（如 İ）小写后变长，将已命中的首尾映射回原文。
      let at = 0, source = 0, start = 0;
      for (const char of text) {
        if (at <= index) start = source;
        at += char.toLowerCase().length;
        source += char.length;
        if (at >= index + lower.length) return { index: start, length: source - start };
      }
    };
  }
  // 不把用户输入当作正则语法。直接返回原字符串上的下标，避免大小写转换改变长度。
  const pattern = new RegExp(query.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'), 'iu');
  return (text) => {
    const found = pattern.exec(text);
    return found ? { index: found.index, length: found[0].length } : undefined;
  };
}

const RADIUS = 25;
const splitsPair = (value: string, index: number) =>
  index > 0 && index < value.length && value.codePointAt(index - 1)! > 0xffff;

export function searchSnippet(text: string, match?: Match): Snippet {
  const index = match?.index ?? 0;
  const end = index + (match?.length ?? 0);
  let from = Math.max(0, index - RADIUS);
  let to = Math.min(text.length, match ? end + RADIUS : 80);
  let highlightEnd = Math.min(end, index + 120);
  if (splitsPair(text, from)) from--;
  if (splitsPair(text, to)) to++;
  if (splitsPair(text, highlightEnd)) highlightEnd++;
  return {
    before: (from ? '…' : '') + text.slice(from, index),
    match: text.slice(index, highlightEnd) + (highlightEnd < end ? '…' : ''),
    after: text.slice(end, to) + (to < text.length ? '…' : ''),
  };
}

export function searchMessages(messages: readonly UIMessage[], find: Find, scope: MsgScope, limit: number) {
  const results: MsgResult[] = [];
  let roundIndex = 0;
  let total = 0;
  for (const m of messages) {
    if (m.hidden || m.role === 'error' || (m.synthetic && m.carryForwardInContext)) continue;
    if (m.role === 'user') roundIndex++;
    if (!m.content || (scope !== 'all' && m.role !== scope)) continue;
    const match = find(m.content);
    if (!match) continue;
    total++;
    if (results.length < limit) {
      results.push({ id: m.id, role: m.role, timestamp: m.timestamp, roundIndex, snippet: searchSnippet(m.content, match) });
    }
  }
  return { results, total };
}
