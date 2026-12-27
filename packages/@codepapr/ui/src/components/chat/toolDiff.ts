import type { UIToolInvocation } from '../../store/agentStore';
import { toolFilePath, withoutFileLocation } from '../../utils/toolFilePath';

interface Edit { search: string; replace: string }
export interface DiffInfo {
  filePath: string;
  added: number;
  deleted: number;
  created: boolean;
  content?: string;
  edits: Edit[];
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function fileInfo(file: unknown): DiffInfo | undefined {
  if (!record(file) || file.intercepted || typeof file.path !== 'string' || !file.path.trim()) return;
  const change = record(file.change) ? file.change : {};
  return {
    filePath: file.path, edits: [], created: change.kind === 'created',
    added: typeof change.added === 'number' ? change.added : 0,
    deleted: typeof change.deleted === 'number' ? change.deleted : 0,
  };
}

function appendEdit(file: DiffInfo, patch: Record<string, unknown>): boolean {
  const { search, replace } = patch;
  if (typeof search !== 'string' || typeof replace !== 'string') return false;
  file.edits.push({ search, replace });
  return true;
}

function pathKey(value: string) {
  return withoutFileLocation(value).replace(/\\/g, '/').replace(/\/\.\//g, '/');
}

export function extractDiffInfos(tool: UIToolInvocation): DiffInfo[] {
  const { name, output } = tool;
  if (!output || tool.status !== 'success') return [];
  const edit = name === 'edit' || name === 'workspace_apply_patch';
  const write = name === 'write' || name === 'workspace_write_file';
  const batch = name === 'patch' || name === 'workspace_apply_diff';
  if (!write && !edit && !batch) return [];

  let parsed: unknown;
  try { parsed = JSON.parse(output); } catch { return []; }
  const args = tool.arguments;
  if (!record(parsed) || !record(args) || parsed.intercepted) return [];
  if (!batch) {
    const info = fileInfo(parsed);
    if (!info) return [];
    if (edit) return appendEdit(info, args) ? [info] : [];
    if (typeof args.content !== 'string') return [];
    return [{ ...info, content: args.content }];
  }

  // 宿主按文件合并补丁，文件顺序不保证与输入相同。无法核对时展示原始结果。
  if (!Array.isArray(args.patches) || !Array.isArray(parsed.files)) return [];
  const files = new Map<string, DiffInfo>();
  for (const file of parsed.files) {
    const info = fileInfo(file);
    if (!info) return [];
    const key = pathKey(info.filePath);
    if (files.has(key)) return [];
    files.set(key, info);
  }
  for (const patch of args.patches) {
    if (!record(patch)) return [];
    const path = toolFilePath(patch);
    const file = path && files.get(pathKey(path));
    if (!file || !appendEdit(file, patch)) return [];
  }
  const results = [...files.values()];
  return results.every(info => info.edits.length) ? results : [];
}

const PREVIEW_LINES = 300;
const PREVIEW_CHARS = 20_000;

/** 只在用户展开某个文件后构建预览，先限制字符，再切行。 */
export function buildDiffPreview(info: DiffInfo) {
  const lines: string[] = [];
  let remaining = PREVIEW_CHARS;
  let truncated = false;
  const append = (prefix: string, text: string) => {
    if (!text || truncated) return;
    const available = PREVIEW_LINES - lines.length;
    if (!available || !remaining) { truncated = true; return; }
    const part = text.slice(0, remaining).split(/\r?\n/, available + 1);
    truncated = text.length > remaining || part.length > available;
    for (const line of part.slice(0, available)) lines.push(prefix + line);
    remaining -= text.length;
  };
  if (info.content !== undefined) {
    append(info.created ? '+' : '', info.content);
  } else {
    for (const [i, edit] of info.edits.entries()) {
      if (info.edits.length > 1) append('@@ ', (i + 1) + '/' + info.edits.length + ' @@');
      append('-', edit.search);
      append('+', edit.replace);
      if (truncated) break;
    }
  }
  return { lines, truncated };
}

export function diffLineClass(line: string): string {
  if (line.startsWith('@@')) return 'bg-info-bg text-info';
  if (line.startsWith('+')) return 'bg-ok-bg text-ok';
  if (line.startsWith('-')) return 'bg-danger-bg text-danger';
  return 'text-fg-muted';
}
