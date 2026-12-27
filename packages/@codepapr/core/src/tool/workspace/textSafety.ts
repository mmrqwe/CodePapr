/** Unicode mode treats a valid surrogate pair as one code point outside this range. */
export function assertValidUtf16(value: string): void {
  if (/[\uD800-\uDFFF]/u.test(value)) {
    throw new Error('文本包含不完整的 UTF-16 代理对，无法安全写入。');
  }
}
