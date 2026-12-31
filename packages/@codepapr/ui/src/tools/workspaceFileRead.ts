import { invoke } from '@tauri-apps/api/core';
import { IS_LITE } from '../buildFlavor';
import { lspLanguageFromPath } from '../utils/editorLanguage';
import { MAX_FILE_BYTES } from './workspaceFileChecks';
import {
  extractFileSymbols, findSymbolByName, formatOutline, OUTLINE_LINE_THRESHOLD,
  type ReadFileArgs, type ReadFileResult,
} from './workspaceToolHelpers';

function lineBreakWidth(text: string, offset: number): number {
  const code = text.charCodeAt(offset);
  if (code === 13) return text.charCodeAt(offset + 1) === 10 ? 2 : 1;
  return code === 10 ? 1 : 0;
}

function firstMatchingLine(content: string, symbol: string): number {
  if (/[\r\n]/.test(symbol)) return 0;
  // 大小写转换可能改变 Unicode 偏移，只取行号，用原文切片。
  const lower = content.toLowerCase();
  const match = lower.indexOf(symbol.toLowerCase());
  if (match < 0) return 0;
  let line = 1;
  for (let i = 0; i < match; i++) {
    const width = lineBreakWidth(lower, i);
    if (!width) continue;
    line++;
    i += width - 1;
  }
  return line;
}

/** 仅保留窗口边界，避免为几行预览复制整份文件的行数组。 */
function symbolWindow(file: ReadFileResult, first: number, last: number) {
  const text = file.content;
  let line = 1;
  let start = first === 1 ? 0 : text.length;
  let end = text.length;
  for (let i = 0; i < text.length; i++) {
    const width = lineBreakWidth(text, i);
    if (!width) continue;
    if (line === last) {
      end = i;
      break;
    }
    i += width - 1;
    if (i + 1 === text.length) break;
    line++;
    if (line === first) start = i + 1;
  }
  const offset = (file.startLine ?? 1) - 1;
  return {
    ...file, content: text.slice(start, end), startLine: first + offset, endLine: line + offset,
    truncatedByRange: file.truncatedByRange || start > 0 || end < text.length,
  };
}

async function readSymbol(file: ReadFileResult, languageId: string | null, symbol: string) {
  const target = IS_LITE ? undefined : findSymbolByName(await extractFileSymbols(languageId, file.content), symbol);
  if (target) {
    const part = symbolWindow(file, target.line, target.endLine);
    return {
      ...part, symbol: target.name, symbolKind: target.kind,
      note: `已用 AST 定位符号 ${target.name} (${target.kind}) L${part.startLine}-L${part.endLine}，仅返回该符号代码。`,
    };
  }
  const line = firstMatchingLine(file.content, symbol);
  if (line > 0) {
    const part = symbolWindow(file, Math.max(1, line - 5), line + 20);
    return {
      ...part,
      note: IS_LITE
        ? `文本搜索 "${symbol}"，返回首个匹配行附近 L${part.startLine}-L${part.endLine}。`
        : `该语言无 AST 支持或未找到符号 "${symbol}"，已降级文本搜索，返回首个匹配行附近 L${part.startLine}-L${part.endLine}。`,
    };
  }
  const scope = file.truncatedByRange || file.truncatedByBytes ? '可读取的部分内容' : '全文';
  const note = IS_LITE ? `未找到文本 "${symbol}"` : `未能定位符号 "${symbol}"（无 AST 支持且文本未匹配）`;
  return { ...file, note: `${note}，已返回${scope}。` };
}

/** 符号和范围查询都需要按实际返回内容报告截断状态。 */
export async function readWorkspaceFile(workspacePath: string, request: ReadFileArgs) {
  const { relativePath, symbol, ...range } = request;
  const file = await invoke<ReadFileResult>('read_text_file', {
    workspacePath, relativePath, ...(symbol ? { maxBytes: MAX_FILE_BYTES } : range),
  });
  const languageId = lspLanguageFromPath(relativePath);
  if (symbol) return readSymbol(file, languageId, symbol);
  if (IS_LITE) return file;

  const positioned = range.startLine != null || range.endLine != null || range.aroundLine != null || file.locationLine != null;
  if (!positioned && languageId && file.totalLines > OUTLINE_LINE_THRESHOLD && !file.truncatedByBytes && !file.truncatedByRange) {
    const symbols = await extractFileSymbols(languageId, file.content);
    if (symbols.length > 0) {
      return {
        ...file,
        outline: formatOutline(symbols),
        outlineNote: `文件较大（${file.totalLines} 行），已附带 ${symbols.length} 个符号大纲；可用 read(relativePath, symbol: "符号名") 精确读取某个符号。`,
      };
    }
  }
  return file;
}
