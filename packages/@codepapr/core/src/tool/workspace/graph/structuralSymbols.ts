import type { StructuralSymbol } from './graphTypes';
import { extractJsTsStructuralSymbols } from './jsTsSymbols';
import { maskNonCode } from './codeMask';
import { extractBraceSymbols } from './braceSymbols';
import { languageFromPath } from './graphLanguage';

function extractPythonStructuralSymbols(content: string): StructuralSymbol[] {
  const symbols: StructuralSymbol[] = [];
  const classStack: Array<{ name: string; indent: number }> = [];

  for (const [lineIdx, rawLine] of maskNonCode(content, 'python').split(/\r?\n/).entries()) {
    const lineNum = lineIdx + 1;
    const indent = rawLine.search(/\S/);
    if (indent === -1) continue;
    const trimmed = rawLine.trim();

    while (classStack.length > 0 && indent <= classStack[classStack.length - 1].indent) {
      classStack.pop();
    }

    const classMatch = trimmed.match(/^(?:async\s+)?class\s+([A-Za-z_]\w*)(?:\(([^)]*)\))?/);
    if (classMatch) {
      const name = classMatch[1];
      const baseSig = classMatch[2] ? `class ${name}(${classMatch[2].trim()})` : `class ${name}`;
      symbols.push({
        name,
        kind: 'class',
        signature: baseSig,
        line: lineNum,
        containerName: classStack.length > 0 ? classStack[classStack.length - 1].name : undefined,
        exported: !name.startsWith('_') || name.startsWith('__'),
      });
      classStack.push({ name, indent });
      continue;
    }

    const funcMatch = trimmed.match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(([^)]*)\)/);
    if (funcMatch) {
      const name = funcMatch[1];
      const isAsync = trimmed.startsWith('async');
      const sig = `${isAsync ? 'async ' : ''}def ${name}(${funcMatch[2].trim()})`;
      const container = classStack.length > 0 ? classStack[classStack.length - 1].name : undefined;
      symbols.push({
        name,
        kind: container ? 'method' : 'function',
        signature: sig,
        line: lineNum,
        containerName: container,
        exported: !name.startsWith('_') || name.startsWith('__'),
        async: isAsync || undefined,
      });
    }
  }

  return symbols;
}

function extractRustStructuralSymbols(content: string): StructuralSymbol[] {
  const symbols: StructuralSymbol[] = [];
  const owners: Array<{ name: string; depth: number }> = [];
  let depth = 0;
  let pending: string | undefined;

  for (const [index, raw] of maskNonCode(content, 'rust').split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line) continue;
    const declaration = line.replace(/^pub(?:\s*\([^)]*\))?\s+/, '');
    const signature = line.split(/[;{]/, 1)[0].trimEnd();
    const exported = line.startsWith('pub');
    const type = declaration.match(/^(?:unsafe\s+)?(struct|enum|trait)\s+([\p{ID_Continue}]+)/u);
    const impl = line.match(/^(?:unsafe\s+)?impl(?:\s*<[^>]*>)?\s+(?:[^{};]+?\s+for\s+)?(?:\w+::)*([\p{ID_Continue}]+)/u);
    if (type) {
      symbols.push({ name: type[2], kind: type[1], line: index + 1, signature, exported });
      if (type[1] === 'trait') pending = type[2];
    } else if (impl) {
      pending = impl[1];
    } else {
      const fn = declaration.match(/^(?:(?:async|const|unsafe|extern)\s+)*fn\s+([\p{ID_Continue}]+)\s*[<(]/u);
      if (fn) {
        const owner = owners.at(-1);
        const containerName = owner?.depth === depth ? owner.name : undefined;
        symbols.push({
          name: fn[1], kind: containerName ? 'method' : 'function', line: index + 1,
          signature, exported, containerName, async: /\basync\b/.test(declaration) || undefined,
        });
      }
    }
    for (const ch of line) {
      if (ch === '{') {
        depth++;
        if (pending) owners.push({ name: pending, depth });
        pending = undefined;
      } else if (ch === '}') {
        if (owners.at(-1)?.depth === depth) owners.pop();
        depth = Math.max(depth - 1, 0);
      } else if (ch === ';') {
        pending = undefined;
      }
    }
  }
  return symbols;
}

function extractGoStructuralSymbols(content: string): StructuralSymbol[] {
  const symbols: StructuralSymbol[] = [];
  for (const [index, raw] of maskNonCode(content, 'c-like').split(/\r?\n/).entries()) {
    const line = raw.trim();
    const type = line.match(/^type\s+([\p{ID_Continue}]+)(?:\s*\[[^\]]+\])?\s+(struct|interface)\b/u);
    const fn = line.match(/^func\s+(?:\(([^)]+)\)\s*)?([\p{ID_Continue}]+)\s*(?:\[[^\]]+\]\s*)?\(/u);
    const name = type?.[1] ?? fn?.[2];
    if (!name) continue;
    // A receiver may include a parameter name, a pointer and type arguments.
    const containerName = fn?.[1]?.split('[', 1)[0].trim().match(/[\p{ID_Continue}]+$/u)?.[0];
    symbols.push({
      name, kind: type?.[2] ?? (containerName ? 'method' : 'function'),
      line: index + 1, signature: line.split('{', 1)[0].trimEnd(), containerName,
      exported: /^\p{Lu}/u.test(name),
    });
  }
  return symbols;
}

export function extractStructuralSymbols(path: string, content: string): StructuralSymbol[] {
  const language = languageFromPath(path);
  switch (language) {
    case 'python': return extractPythonStructuralSymbols(content);
    case 'rust': return extractRustStructuralSymbols(content);
    case 'go': return extractGoStructuralSymbols(content);
    case 'java': case 'csharp': case 'cpp': case 'swift':
      return extractBraceSymbols(content, language);
    case 'javascript': case 'typescript':
      return extractJsTsStructuralSymbols(content);
    default: return [];
  }
}
