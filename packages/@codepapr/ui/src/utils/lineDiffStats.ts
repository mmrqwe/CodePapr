export interface LineDiffStats {
  added: number;
  deleted: number;
  beforeLines: number;
  afterLines: number;
}

export function countLines(content: string): number {
  if (!content) return 0;
  let count = 1;
  for (let at = content.indexOf('\n'); at >= 0; at = content.indexOf('\n', at + 1)) count++;
  return count;
}

// 只展示有界的精确结果。重复行过多且改动很大时，保留 Monaco 视图，省略统计。
export const MAX_DIFF_INPUT = 1_200_000;
const MAX_EDIT_DISTANCE = 768;
const MAX_COMPARISONS = 500_000;
const MAX_SPARSE_MATCHES = 160_000;

function commonLines(a: string[], b: string[]): number | null {
  if (Math.abs(a.length - b.length) > MAX_EDIT_DISTANCE) return null;
  // Myers 只保留最远到达位置。最短编辑距离 d = 增加 + 删除，
  // 所以共同的行数为 (a.length + b.length - d) / 2，无需保存、回溯路径。
  const limit = Math.min(a.length + b.length, MAX_EDIT_DISTANCE);
  const offset = limit + 1;
  const frontier = new Int32Array(2 * limit + 3);
  let remaining = MAX_COMPARISONS;
  for (let depth = 0; depth <= limit; depth++) {
    for (let k = -depth; k <= depth; k += 2) {
      const index = k + offset;
      let x = k === -depth || (k !== depth && frontier[index - 1] < frontier[index + 1])
        ? frontier[index + 1] : frontier[index - 1] + 1;
      let y = x - k;
      while (x < a.length && y < b.length && a[x] === b[y]) {
        if (--remaining < 0) return null;
        x++;
        y++;
      }
      if (x >= a.length && y >= b.length) return (a.length + b.length - depth) / 2;
      frontier[index] = x;
    }
  }
  return null;
}

function sparseCommonLines(a: string[], b: string[]): number | null {
  // 大规模替换、重排时，Hunt–Szymanski 只访问实际相同的行对。
  // 对 b 中的同文行按下标倒序遍历，保证 a 的每行最多计入一次。
  if (a.length < b.length) return sparseCommonLines(b, a);
  const last = new Map<string, number>();
  const previous = new Int32Array(b.length + 1);
  for (let i = 1; i <= b.length; i++) {
    previous[i] = last.get(b[i - 1]) ?? 0;
    last.set(b[i - 1], i);
  }
  const tails = new Int32Array(b.length);
  let length = 0;
  let remaining = MAX_SPARSE_MATCHES;
  for (const line of a) {
    for (let i = last.get(line) ?? 0; i > 0; i = previous[i]) {
      if (--remaining < 0) return null;
      let lo = 0, hi = length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (tails[mid] < i) lo = mid + 1;
        else hi = mid;
      }
      tails[lo] = i;
      if (lo === length) length++;
    }
  }
  return length;
}

function splitLines(text: string): string[] {
  return text.includes('\r') ? text.split(/\r?\n/) : text.split('\n');
}

export function computeLineDiffStats(before: string, after: string): LineDiffStats | null {
  if (!before || !after || before === after) {
    const beforeLines = countLines(before);
    const afterLines = before === after ? beforeLines : countLines(after);
    return {
      added: before ? 0 : afterLines, deleted: after ? 0 : beforeLines, beforeLines, afterLines,
    };
  }
  const size = before.length + after.length;
  if (size > MAX_DIFF_INPUT || (size > 120_000 && countLines(before) + countLines(after) > 120_000)) return null;

  const a = splitLines(before);
  const b = splitLines(after);
  const beforeLines = a.length;
  const afterLines = b.length;
  const result = (common: number) => ({
    added: afterLines - common, deleted: beforeLines - common, beforeLines, afterLines,
  });
  const min = Math.min(beforeLines, afterLines);
  let start = 0, end = 0;
  while (start < min && a[start] === b[start]) start++;
  while (start + end < min && a[beforeLines - 1 - end] === b[afterLines - 1 - end]) end++;
  if (start + end === min) return result(min);

  a.length -= end;
  b.length -= end;
  const middleA = start ? a.slice(start) : a;
  const middleB = start ? b.slice(start) : b;
  const common = commonLines(middleA, middleB) ?? sparseCommonLines(middleA, middleB);
  return common == null ? null : result(start + common + end);
}
