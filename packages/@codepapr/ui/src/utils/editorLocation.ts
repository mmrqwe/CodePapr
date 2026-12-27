import type { PreviewLocation } from './projectDiagnosticLocations';

// 搜索摘要可能从行中间开始。只有读取原行后才能把码点列换算为 Monaco 的 UTF-16 列。
export function editorColumn(text: string, column: number, encoding: PreviewLocation['columnEncoding']) {
  if (encoding !== 'codepoint') return column;
  let offset = 0;
  for (let point = 1; point < column; point++) {
    if (offset >= text.length) return undefined;
    offset += text.codePointAt(offset)! > 0xffff ? 2 : 1;
  }
  return offset + 1;
}

export function previewContains(text: string, firstLine: number, target: PreviewLocation, complete = false): boolean {
  if (target.line < firstLine) return false;
  const breaks = /\r\n?|\n/g;
  for (let line = firstLine; line < target.line; line++) {
    if (!breaks.exec(text)) return false;
  }
  const start = breaks.lastIndex;
  // Monaco has a real final empty line after a newline, even for an empty file.
  // A truncated prefix cannot establish EOF, and a text match needs a character.
  if (start >= text.length) return complete && target.columnEncoding !== 'codepoint' && target.column === 1;
  const end = breaks.exec(text)?.index ?? text.length;
  const line = text.slice(start, end);
  const column = editorColumn(line, target.column, target.columnEncoding);
  return column !== undefined && column >= 1 && column <= line.length + (target.columnEncoding === 'codepoint' ? 0 : 1);
}
