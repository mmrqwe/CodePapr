import { describe, expect, it } from 'vitest';
import { computeLineDiffStats, countLines } from './lineDiffStats';

// 只用于小样本核对。二维递推直接计算最长公共子序列，不使用生产代码的路径算法。
function reference(before: string, after: string) {
  const a = before ? before.replaceAll('\r\n', '\n').split('\n') : [];
  const b = after ? after.replaceAll('\r\n', '\n').split('\n') : [];
  let previous = new Uint32Array(b.length + 1);
  for (const line of a) {
    const row = new Uint32Array(b.length + 1);
    for (let j = 1; j <= b.length; j++) {
      row[j] = b[j - 1] === line ? previous[j - 1] + 1 : Math.max(row[j - 1], previous[j]);
    }
    previous = row;
  }
  const common = previous[b.length];
  return { added: b.length - common, deleted: a.length - common, beforeLines: a.length, afterLines: b.length };
}

describe('lineDiffStats', () => {
  it('counts lines consistently', () => {
    expect(countLines('')).toBe(0);
    expect(countLines('a')).toBe(1);
    expect(countLines('a\nb\n')).toBe(3);
  });

  it('computes added and deleted lines from two versions', () => {
    const stats = computeLineDiffStats(
      ['const a = 1;', 'const b = 2;', 'console.log(a + b);'].join('\n'),
      ['const a = 1;', 'const c = 3;', 'console.log(a + c);', 'export {};'].join('\n')
    );

    expect(stats).toEqual({
      added: 3,
      deleted: 2,
      beforeLines: 3,
      afterLines: 4,
    });
  });

  it('matches an independent reference for line endings, repeated lines and random edits', () => {
    let seed = 0x21d;
    const next = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n);
    const file = () => Array.from({ length: next(24) }, () =>
      ['', 'x', 'x', '🚀', '中文', ' ', 'x\r'][next(7)]).join(next(2) ? '\n' : '\r\n');
    for (let i = 0; i < 800; i++) {
      const before = file();
      const after = file();
      expect(computeLineDiffStats(before, after)).toEqual(reference(before, after));
    }
  });

  it('matches the reference for sparse duplicates beyond the short-edit limit', () => {
    const lines = Array.from({ length: 850 }, (_, n) => String(Math.floor(n / 3)));
    const before = lines.join('\n');
    const after = lines.reverse().join('\r\n');
    expect(computeLineDiffStats(before, after)).toEqual(reference(before, after));
  });

  it('counts large additions, deletions, replacements and reorders exactly', () => {
    const lines = Array.from({ length: 20_000 }, (_, i) => 'v' + i);
    const file = lines.join('\n');
    expect(computeLineDiffStats('', file)).toMatchObject({ added: lines.length, deleted: 0 });
    expect(computeLineDiffStats(file, '')).toMatchObject({ added: 0, deleted: lines.length });
    expect(computeLineDiffStats(file, file.replaceAll('v', 'x'))).toMatchObject({ added: 20_000, deleted: 20_000 });
    expect(computeLineDiffStats(file, lines.reverse().join('\n'))).toMatchObject({ added: 19_999, deleted: 19_999 });
  });

  it('distinguishes an over-budget dense diff from a verified zero', () => {
    const left = 'left\n'.repeat(10_000);
    const right = 'right\n'.repeat(10_000);
    expect(computeLineDiffStats(left + right, right + left)).toBeNull();
    expect(computeLineDiffStats(left, left)).toMatchObject({ added: 0, deleted: 0 });
  });
});
