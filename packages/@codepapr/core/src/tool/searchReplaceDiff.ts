import { normalizeWorkspacePath } from './workspace/fileUri';
import { assertValidUtf16 } from './workspace/textSafety';

export interface ApplySearchReplacePatchPlan {
  search: string;
  replace: string;
  replaceAll?: boolean;
  expectedOccurrences?: number;
}

export interface ApplySearchReplaceDiffPatch extends ApplySearchReplacePatchPlan {
  relativePath: string;
}

export interface ApplySearchReplaceDiffFile {
  path: string;
  content: string;
  patches: number;
  replacements: number;
}

export interface ApplySearchReplaceDiffResult {
  files: ApplySearchReplaceDiffFile[];
  totalFiles: number;
  totalPatches: number;
  totalReplacements: number;
}

export class SearchReplaceDiffError extends Error {
  constructor(
    readonly patchNumber: number,
    readonly patch: ApplySearchReplaceDiffPatch,
    readonly content: string,
    cause: unknown,
  ) {
    const message = cause instanceof Error ? cause.message : String(cause);
    super(`补丁 ${patchNumber} (${patch.relativePath}) 应用失败: ${message}`);
  }
}

export interface SearchOccurrenceLocation {
  line: number;
  column: number;
}

// 与 workspace_fs::MAX_WRITE_BYTES 一致。LF 归一化后的结果是实际写入量
// 的下限，先拒绝必然超限的展开，恢复 CRLF 后仍由写入端检查最终字节数。
const MAX_WRITE_BYTES = 20_000_000;

function checkExpandedSize(content: string, search: string, replace: string, count: number): void {
  const units = content.length + count * (replace.length - search.length);
  if (units * 3 <= MAX_WRITE_BYTES) return; // 每个 UTF-16 码元至多 3 个 UTF-8 字节
  const encoder = new TextEncoder();
  const bytes = (text: string) => encoder.encode(text).length;
  if (units > MAX_WRITE_BYTES ||
      bytes(content) + count * (bytes(replace) - bytes(search)) > MAX_WRITE_BYTES) {
    throw new Error(`替换后内容超过写入上限 ${MAX_WRITE_BYTES} bytes，请缩小替换范围`);
  }
}

export function locateSearchOccurrences(
  content: string,
  search: string
): SearchOccurrenceLocation[] {
  return summarizeSearchOccurrences(content, search, Infinity).locations;
}

/** 全文计数，仅保留需要显示的命中位置。 */
export function summarizeSearchOccurrences(
  content: string, search: string, sampleLimit: number,
): { total: number; locations: SearchOccurrenceLocation[] } {
  const locations: SearchOccurrenceLocation[] = [];
  if (!search) return { total: 0, locations };

  const searchLf = search.replace(/\r\n/g, '\n');
  const contentLf = content.includes('\r\n') ? content.replace(/\r\n/g, '\n') : content;
  let total = 0;
  let line = 1;
  let lineStart = 0;
  let cursor = 0;
  for (let index = contentLf.indexOf(searchLf); index >= 0; index = contentLf.indexOf(searchLf, index + searchLf.length)) {
    total++;
    if (total <= sampleLimit) {
      while (cursor < index) {
        const code = contentLf.charCodeAt(cursor++);
        if (code === 10 || code === 13) {
          line++;
          lineStart = cursor;
        }
      }
      locations.push({ line, column: index - lineStart + 1 });
    }
  }

  return { total, locations };
}

export function applySearchReplacePatch(
  content: string,
  plan: ApplySearchReplacePatchPlan
): { content: string; replacements: number } {
  if (!plan.search) {
    throw new Error('search 不能为空');
  }
  assertValidUtf16(plan.search);
  assertValidUtf16(plan.replace);

  const fileHasCrLf = content.includes('\r\n');
  const searchLf = plan.search.replace(/\r\n/g, '\n');
  const replaceLf = plan.replace.replace(/\r\n/g, '\n');
  const contentLf = fileHasCrLf ? content.replace(/\r\n/g, '\n') : content;

  // 数量校验不需要为每次命中分配行列对象和区间数组。
  const first = contentLf.indexOf(searchLf);
  let occurrences = 0;
  for (let i = first; i !== -1; i = contentLf.indexOf(searchLf, i + searchLf.length)) {
    occurrences++;
  }

  if (occurrences === 0) {
    throw new Error('未找到要替换的文本块，请用 read 重新读取文件并核对 search 的内容和空白');
  }

  if (
    typeof plan.expectedOccurrences === 'number' &&
    Number.isFinite(plan.expectedOccurrences) &&
    plan.expectedOccurrences !== occurrences
  ) {
    throw new Error(`预期匹配 ${plan.expectedOccurrences} 处，实际匹配 ${occurrences} 处`);
  }

  if (occurrences > 1 && !plan.replaceAll) {
    // expectedOccurrences 只是数量校验器（前面已核对数量），不能消歧——
    // 明确告知，避免 LLM 按提示设置后仍失败、陷入死循环。
    const expectedClarification =
      typeof plan.expectedOccurrences === 'number'
        ? '（expectedOccurrences 只能校验数量，不能消歧；请加长 search 或设置 replaceAll=true）'
        : '';
    throw new Error(
      `匹配到 ${occurrences} 处文本块，请改用更精确的 search 或设置 replaceAll=true${expectedClarification}`
    );
  }

  if (searchLf === replaceLf) {
    throw new Error('替换前后内容完全一致，search 和 replace 不能相同');
  }
  checkExpandedSize(contentLf, searchLf, replaceLf, occurrences);

  // 混合换行时仅改匹配区域，保留未触及行的原始字节。
  if (fileHasCrLf && /(^|[^\r])\n/.test(content)) {
    return {
      content: spliceMixedEol(content, contentLf, searchLf, replaceLf, first),
      replacements: occurrences,
    };
  }

  // 按字面量替换，避免 String.replace 展开 $& 等模式。
  const resultLf = occurrences === 1
    ? contentLf.slice(0, first) + replaceLf + contentLf.slice(first + searchLf.length)
    : contentLf.split(searchLf).join(replaceLf);
  return {
    content: fileHasCrLf ? resultLf.replace(/\n/g, '\r\n') : resultLf,
    replacements: occurrences,
  };
}

/** 混合换行文件的原文拼接：#24。
 *  在 LF 规范化空间定位替换区间，映射回原文偏移后做字节级拼接：
 *  - 区间外：原文切片原样保留（行尾逐字节不变）；
 *  - 区间内：replace 文本的换行统一采用「被替换首行」的原始行尾；
 *  - search 不以换行结尾且紧随其后是换行时，把该换行并入区间（被触碰的
 *    最后一行的行尾也跟随区域风格，与替换前行数无关，行数变化不错位）。 */
function spliceMixedEol(
  original: string,
  contentLf: string,
  searchLf: string,
  replaceLf: string,
  first: number
): string {
  // LF 规范化偏移 → 原文偏移（\r\n 对应的换行指向 \r）
  const lfToOrig = new Uint32Array(contentLf.length + 1);
  let offset = 0;
  for (let i = 0; i < original.length; i += 1) {
    lfToOrig[offset++] = i;
    if (original[i] === '\r' && original[i + 1] === '\n') {
      i += 1;
    }
  }
  lfToOrig[offset] = original.length;

  // 区域行尾：首个替换区间所在行的原始行尾；该行无换行（文件末尾）时用主导行尾
  const firstNewline = contentLf.indexOf('\n', first);
  const regionEol = firstNewline === -1
    ? dominantLineEnding(original)
    : original[lfToOrig[firstNewline]!] === '\r' ? '\r\n' : '\n';
  const replaceWithEol = regionEol === '\n' ? replaceLf : replaceLf.replace(/\n/g, regionEol);

  let out = '';
  let prevOrigEnd = 0;
  let spanStart = first;
  while (spanStart !== -1) {
    const spanEnd = spanStart + searchLf.length;
    const next = contentLf.indexOf(searchLf, spanEnd);
    // 下一处匹配若从这处换行开始，由下一处匹配处理该换行。
    const extendsTrailingEol = !searchLf.endsWith('\n') && contentLf[spanEnd] === '\n'
      && next !== spanEnd;
    const origStart = lfToOrig[spanStart]!;
    const origEnd = lfToOrig[extendsTrailingEol ? spanEnd + 1 : spanEnd]!;
    const piece = extendsTrailingEol ? replaceWithEol + regionEol : replaceWithEol;
    out += original.slice(prevOrigEnd, origStart) + piece;
    prevOrigEnd = origEnd;
    spanStart = next;
  }
  out += original.slice(prevOrigEnd);
  return out;
}

/** 文件主导行尾：CRLF 行数多于 LF 行数 → CRLF，否则 LF（混合文件按多数派）。 */
function dominantLineEnding(content: string): string {
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === '\n') {
      if (i > 0 && content[i - 1] === '\r') {
        crlf += 1;
      } else {
        lf += 1;
      }
    }
  }
  return crlf > lf ? '\r\n' : '\n';
}

export function applySearchReplaceDiff(
  fileContents: Record<string, string>,
  patches: ApplySearchReplaceDiffPatch[]
): ApplySearchReplaceDiffResult {
  if (patches.length === 0) {
    throw new Error('patches 不能为空');
  }

  const pendingFiles = new Map<string, ApplySearchReplaceDiffFile>();

  patches.forEach((patch, index) => {
    if (!patch.relativePath.trim()) {
      throw new Error(`补丁 ${index + 1} relativePath 不能为空`);
    }

    // 同一文件的 ./、重复分隔符和 Windows 斜杠写法必须共用编辑进度。
    // 输出保留首次传入的路径，调用方还要用它取出写前快照做回滚。
    const key = normalizeWorkspacePath(patch.relativePath);
    const current = pendingFiles.get(key) ?? {
      path: patch.relativePath,
      content: fileContents[patch.relativePath],
      patches: 0,
      replacements: 0,
    };

    if (typeof current.content !== 'string') {
      throw new Error(`补丁 ${index + 1} (${patch.relativePath}) 应用失败: 缺少文件内容`);
    }
    if (current.path !== patch.relativePath &&
        fileContents[current.path] !== fileContents[patch.relativePath]) {
      throw new Error(`补丁 ${index + 1} (${patch.relativePath}) 与 ${current.path} 的文件快照不一致，请重新读取`);
    }

    try {
      const patched = applySearchReplacePatch(current.content, patch);
      pendingFiles.set(key, {
        path: current.path,
        content: patched.content,
        patches: current.patches + 1,
        replacements: current.replacements + patched.replacements,
      });
    } catch (error) {
      throw new SearchReplaceDiffError(index + 1, patch, current.content, error);
    }
  });

  const files = [...pendingFiles.values()];
  return {
    files,
    totalFiles: files.length,
    totalPatches: patches.length,
    totalReplacements: files.reduce((sum, file) => sum + file.replacements, 0),
  };
}
