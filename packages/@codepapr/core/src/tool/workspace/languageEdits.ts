import type { WorkspaceBatchWrite, WorkspaceHost, WorkspaceHostReadTextFileResult } from './host';
import { relativePathFromFileUri, workspaceFileUri, workspacePathKey } from './fileUri';
import { assertValidUtf16 } from './textSafety';

export interface WorkspaceCodeOperationResult {
  available: boolean;
  ok: boolean;
  changedFiles: string[];
  appliedEdits: number;
  message: string;
  actionTitle?: string;
  failedFiles?: string[];
}

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspTextEdit {
  range: LspRange;
  newText: string;
}

export interface LspWorkspaceEdit {
  changes?: Record<string, LspTextEdit[]>;
  documentChanges?: Array<
    | {
        textDocument?: { uri?: string };
        edits?: LspTextEdit[];
      }
    | {
        kind?: string;
        uri?: string;
        oldUri?: string;
        newUri?: string;
      }
  >;
}

// file:行号 触发窗口读取，即使窗口覆盖小文件的全部行，换行也可能已被规范化。
export function isPartialDocument(file: WorkspaceHostReadTextFileResult): boolean {
  return !!file.truncatedByBytes || !!file.truncatedByRange || file.locationLine != null;
}

export function unavailableOperation(message: string): WorkspaceCodeOperationResult {
  return {
    available: false,
    ok: false,
    changedFiles: [],
    appliedEdits: 0,
    message,
  };
}

export function failedOperation(message: string, ...failedFiles: string[]): WorkspaceCodeOperationResult {
  return {
    available: true, ok: false, changedFiles: [], appliedEdits: 0, message,
    ...(failedFiles.length ? { failedFiles } : {}),
  };
}

export interface EditSource {
  relativePath: string;
  content: string;
}

export function documentPath(workspacePath: string, path: string): string | null {
  try {
    return relativePathFromFileUri(workspacePath, workspaceFileUri(workspacePath, path));
  } catch {
    return null;
  }
}

export async function readEditSource(host: WorkspaceHost, relativePath: string): Promise<EditSource> {
  const file = await host.readTextFile({ relativePath, maxBytes: 1_000_000 });
  if (isPartialDocument(file)) throw new Error(`文件 ${relativePath} 读取被截断或带行号，无法安全修改。`);
  if (file.path != null) {
    const returned = documentPath(host.workspacePath, file.path);
    if (!returned || workspacePathKey(host.workspacePath, returned) !== workspacePathKey(host.workspacePath, relativePath)) {
      throw new Error(`读取到的文件与 ${relativePath} 不一致，无法安全修改。`);
    }
  }
  return { relativePath, content: file.content };
}

// 将 LSP 位置转换为 JS 字符串偏移。LSP 的 character 以「编码单元」计，具体编码由客户端与服务器
// 在 initialize 阶段通过 general.positionEncodings 协商。本项目的 Rust 客户端【没有】声明支持
// utf-8/utf-32（见 src-tauri/src/lsp.rs 的 initialize capabilities），因此服务器一律回退到规范默认的
// UTF-16；而 JS 字符串索引恰好就是 UTF-16 编码单元，故这里直接用字符串下标换算是正确的。
// 注意：若将来在 Rust 侧加入 positionEncodings 协商（如支持 utf-8），必须同步在此按协商结果转换 character，
// 否则含非 ASCII 字符（CJK/emoji）的文件会出现偏移错位。
function applyTextEdits(content: string, edits: readonly LspTextEdit[]): { content: string; appliedEdits: number } {
  // 建一次行索引。超长列按 LSP 规则钳到该行末尾，不能吞掉换行或下一行。
  const starts = [0];
  const ends: number[] = [];
  for (const match of content.matchAll(/\r\n|\r|\n/g)) {
    ends.push(match.index!);
    starts.push(match.index! + match[0].length);
  }
  ends.push(content.length);
  const positionToOffset = ({ line, character }: LspPosition) => {
    if (!Number.isSafeInteger(line) || line < 0 || !Number.isSafeInteger(character) || character < 0) {
      throw new Error('语言服务返回了无效的行列位置。');
    }
    return line >= starts.length ? content.length : Math.min(ends[line], starts[line] + character);
  };
  const normalized = edits
    .map((edit, index) => ({
      edit,
      index,
      startOffset: positionToOffset(edit.range.start),
      endOffset: positionToOffset(edit.range.end),
    }))
    .sort(
      (left, right) =>
        left.startOffset - right.startOffset ||
        left.endOffset - right.endOffset ||
        left.index - right.index,
    );

  const pieces: string[] = [];
  let cursor = 0;
  let appliedEdits = 0;
  for (const { edit, startOffset, endOffset } of normalized) {
    if (startOffset < cursor || endOffset < startOffset || typeof edit.newText !== 'string') {
      throw new Error('语言服务返回了重叠或无效的文本改动。');
    }
    if (content.slice(startOffset, endOffset) !== edit.newText) appliedEdits++;
    pieces.push(content.slice(cursor, startOffset), edit.newText);
    cursor = endOffset;
  }
  pieces.push(content.slice(cursor));

  const result = pieces.join('');
  assertValidUtf16(result);
  return { content: result, appliedEdits: result === content ? 0 : appliedEdits };
}

function collectWorkspaceEditChanges(workspacePath: string, edit: LspWorkspaceEdit | null | undefined) {
  const changes = new Map<string, { relativePath: string; edits: LspTextEdit[] }>();
  const add = (uri: string | undefined, edits: LspTextEdit[] | undefined) => {
    const relativePath = relativePathFromFileUri(workspacePath, uri);
    if (!relativePath || !Array.isArray(edits)) throw new Error('语言服务返回了工作区外或无效的文件改动。');
    if (edits.length === 0) return;
    const key = workspacePathKey(workspacePath, relativePath);
    if (changes.has(key)) throw new Error(`语言服务为同一文件 ${relativePath} 返回了多份改动，无法确认版本。`);
    changes.set(key, { relativePath, edits });
  };

  if (edit?.documentChanges?.length) {
    for (const change of edit.documentChanges) {
      if (!change || typeof change !== 'object' || !('textDocument' in change)) {
        const kind = change && typeof change === 'object' && 'kind' in change ? change.kind : 'unknown';
        throw new Error(`暂不支持语言服务的文件操作 ${kind}，未应用任何改动。`);
      }
      add(change.textDocument?.uri, change.edits);
    }
  } else {
    for (const [uri, edits] of Object.entries(edit?.changes ?? {})) add(uri, edits);
  }

  return changes;
}

export async function applyWorkspaceEdit(
  host: WorkspaceHost, source: EditSource, edit: LspWorkspaceEdit | null | undefined,
): Promise<WorkspaceCodeOperationResult> {
  if (!host.writeTextFile) return unavailableOperation('当前运行时不支持应用语言服务返回的文件修改。');

  let changes: ReturnType<typeof collectWorkspaceEditChanges>;
  try {
    changes = collectWorkspaceEditChanges(host.workspacePath, edit);
    if (!changes.size) return failedOperation('语言服务没有返回可应用的文本改动。');
    // 即便第一项改动针对其它文件，也必须先确认生成改动的源文档没有过期。
    const current = await readEditSource(host, source.relativePath);
    if (current.content !== source.content) throw new Error(`文件 ${source.relativePath} 在分析期间已修改，请重新读取后重试。`);
  } catch (error) {
    return failedOperation(error instanceof Error ? error.message : String(error), source.relativePath);
  }

  const sourceKey = workspacePathKey(host.workspacePath, source.relativePath);
  const changedFiles: string[] = [];
  const failedFiles: string[] = [];
  const failures: string[] = [];
  let appliedEdits = 0;
  // A rename is one logical change. Prepare every participating file before
  // publishing it on hosts that can verify and roll back a multi-file edit.
  const writeBatch = changes.size > 1 ? host.writeTextFiles?.bind(host) : undefined;
  const pending: WorkspaceBatchWrite[] = [];
  for (const [key, change] of changes) {
    const relativePath = key === sourceKey ? source.relativePath : change.relativePath;
    try {
      const current = key === sourceKey ? source : await readEditSource(host, relativePath);
      const next = applyTextEdits(current.content, change.edits);
      if (next.appliedEdits === 0) continue;
      if (writeBatch) pending.push({ relativePath, content: next.content, original: current.content });
      else await host.writeTextFile({ relativePath, content: next.content });
      changedFiles.push(relativePath);
      appliedEdits += next.appliedEdits;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (writeBatch) return failedOperation(`${relativePath} 无法准备改动，未写入任何文件。${reason}`, relativePath);
      failedFiles.push(relativePath);
      failures.push(`${relativePath} ${reason}`);
      if (error instanceof Error && error.name === 'AbortError') break;
    }
  }
  if (writeBatch && pending.length) {
    try {
      await writeBatch(pending);
    } catch (error) {
      return failedOperation(error instanceof Error ? error.message : String(error), ...changedFiles);
    }
  }

  const failedNote = failedFiles.length > 0
    ? `（${failedFiles.length} 个文件未能应用：${failures.join('；')}）`
    : '';

  return {
    available: true,
    ok: changedFiles.length > 0 && failedFiles.length === 0,
    changedFiles,
    appliedEdits,
    message: changedFiles.length > 0
      ? `已应用 ${appliedEdits} 处语言服务改动。${failedNote}`
      : `没有可应用的改动。${failedNote}`,
    ...(failedFiles.length > 0 ? { failedFiles } : {}),
  };
}
