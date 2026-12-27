import { languageFromPath } from './graphLanguage';

type CommentStyle = 'c-like' | 'javascript' | 'python' | 'mixed' | 'rust' | 'csharp' | 'cpp' | 'ruby' | 'swift';

/** Static import/export clauses, including multiline named bindings. */
export function jsModulePattern(): RegExp {
  return /\b(import|export)\s+((?:type\s+)?(?:[\p{ID_Continue}$]+\s*,\s*)?(?:\{[^{};]*\}|\*(?:\s+as\s+[\p{ID_Continue}$]+)?|[\p{ID_Continue}$]+))\s+from\s+['"]([^'"\r\n]+)['"]/gu;
}

// A slash after an expression is division. At an expression boundary it
// can start a regex, whose braces and calls are literal text.
function regexEnd(text: string, slash: number) {
  if (text[slash - 1] === '<') return; // JSX closing tag
  let previous = slash - 1;
  while (previous >= 0 && /\s/.test(text[previous])) previous--;
  if (previous >= 0 && !/[=(,:;!&|?+\-*%~^<>[{]/.test(text[previous])
    && !/\b(?:return|throw|yield|await|case|typeof|void)$/.test(text.slice(Math.max(0, previous - 8), previous + 1))) return;
  let characterClass = false;
  for (let i = slash + 1; i < text.length; i++) {
    const c = text[i];
    if (c === '\n' || c === '\r') break;
    if (c === '\\') i++;
    else if (c === '[') characterClass = true;
    else if (c === ']') characterClass = false;
    else if (c === '/' && !characterClass) {
      const tag = text[i - 1] === '<';
      while (/[dgimsuvy]/.test(text[i + 1] ?? '')) i++;
      if (/[$\w]/.test(text[i + 1] ?? '') || (tag && text[i + 1] === '>')) return;
      return i + 1;
    }
  }
  return undefined;
}

export function buildCodeMask(content: string, style: CommentStyle): Uint8Array {
  const mask = new Uint8Array(content.length).fill(1);
  const mark = (from: number, to: number): void => {
    for (let i = from; i < to && i < mask.length; i++) {
      if (content[i] !== '\n' && content[i] !== '\r') mask[i] = 0;
    }
  };
  let i = 0;
  const n = content.length;
  const expressions: number[] = [];
  const hashComments = style === 'python' || style === 'ruby';

  const consumeLineComment = (): void => {
    const start = i;
    while (i < n && content[i] !== '\n') i++;
    mark(start, i);
  };

  while (i < n) {
    const ch = content[i];
    const next = i + 1 < n ? content[i + 1] : '';

    if (style === 'ruby' && ch === '=' && (i === 0 || content[i - 1] === '\n')
      && content.startsWith('=begin', i) && /\s/.test(content[i + 6] ?? ' ')) {
      const end = /^=end(?=\s|$)[^\r\n]*/gm;
      end.lastIndex = i + 6;
      const start = i;
      i = end.test(content) ? end.lastIndex : n;
      mark(start, i);
      continue;
    }

    if (style === 'javascript') {
      if (ch === '/' && next !== '/' && next !== '*') {
        const end = regexEnd(content, i);
        if (end) {
          mark(i, end);
          i = end;
          continue;
        }
      }
      const resume = ch === '}' && expressions.length > 0 && expressions.at(-1) === 0;
      if (ch === '`' || resume) {
        if (resume) expressions.pop();
        const start = i++;
        while (i < n) {
          const c = content[i++];
          if (c === '\\') i = Math.min(n, i + 1);
          else if (c === '`') break;
          else if (c === '$' && content[i] === '{') {
            expressions.push(0);
            i++;
            break;
          }
        }
        mark(start, i);
        continue;
      }
      if (expressions.length && (ch === '{' || ch === '}')) {
        expressions[expressions.length - 1] += ch === '{' ? 1 : -1;
      }
    }

    // Rust lifetimes are not character literals. A raw literal can contain
    // unescaped quotes, comment delimiters and arbitrarily many newlines.
    if (style === 'rust') {
      if (ch === "'" && /[\p{ID_Start}_]/u.test(next) && content[i + 2] !== "'") {
        i++;
        continue;
      }
      if (ch === 'r' && (next === '"' || next === '#')) {
        let quote = i + 1;
        while (content[quote] === '#') quote++;
        if (content[quote] === '"') {
          const endToken = '"' + content.slice(i + 1, quote);
          const end = content.indexOf(endToken, quote + 1);
          const start = i;
          i = end < 0 ? n : end + endToken.length;
          mark(start, i);
          continue;
        }
      }
    }
    if (style === 'cpp' && ch === 'R' && next === '"') {
      const open = content.slice(i, i + 20).match(/^R"([^\s\\()]{0,16})\(/);
      if (open) {
        const token = ')' + open[1] + '"';
        const end = content.indexOf(token, i + open[0].length);
        const start = i;
        i = end < 0 ? n : end + token.length;
        mark(start, i);
        continue;
      }
    }
    if (style === 'csharp' && ch === '@' && next === '"') {
      const start = i;
      i += 2;
      while (i < n) {
        if (content[i++] !== '"') continue;
        if (content[i] !== '"') break;
        i++;
      }
      mark(start, i);
      continue;
    }

    if ((ch === '"' || ch === "'") && next === ch && content[i + 2] === ch) {
      const quote = content.slice(i, i + 3);
      const start = i;
      i += 3;
      while (i < n && !content.startsWith(quote, i)) i++;
      if (i < n) i += 3;
      mark(start, i);
      continue;
    }

    if (ch === '"' || ch === "'" || (style !== 'python' && ch === '`')) {
      const quote = ch;
      const start = i;
      i++;
      while (i < n) {
        if (content[i] === '\\') {
          i += 2;
          continue;
        }
        if (content[i] === quote) {
          i++;
          break;
        }
        if (content[i] === '\n' && quote !== '`' && style !== 'ruby') {
          break;
        }
        i++;
      }
      mark(start, i);
      continue;
    }

    if (!hashComments && ch === '/' && next === '/') {
      consumeLineComment();
      continue;
    }
    if (!hashComments && ch === '/' && next === '*') {
      const start = i;
      i += 2;
      let depth = 1;
      while (i < n && depth) {
        if (content[i] === '*' && content[i + 1] === '/') {
          i += 2;
          depth--;
        } else if ((style === 'rust' || style === 'swift') && content[i] === '/' && content[i + 1] === '*') {
          i += 2;
          depth++;
        } else {
          i++;
        }
      }
      mark(start, i);
      continue;
    }
    if ((style === 'mixed' || hashComments) && ch === '#') {
      consumeLineComment();
      continue;
    }

    i++;
  }

  return mask;
}

export function isCodeIndex(mask: Uint8Array, index: number | undefined): boolean {
  return index !== undefined && index >= 0 && index < mask.length && mask[index] === 1;
}

/** Keep offsets, indentation and line breaks while ignoring non-code braces and names. */
export function maskNonCode(content: string, style: CommentStyle): string {
  const mask = buildCodeMask(content, style);
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < content.length) {
    const start = mask.indexOf(0, cursor);
    if (start < 0) break;
    const next = mask.indexOf(1, start);
    const end = next < 0 ? content.length : next;
    parts.push(content.slice(cursor, start), ' '.repeat(end - start));
    cursor = end;
  }
  if (!cursor) return content;
  parts.push(content.slice(cursor));
  return parts.join('');
}

/** A line- and column-preserving view for structural and pattern fallbacks. */
export function maskGraphNonCode(path: string, content: string): string {
  switch (languageFromPath(path)) {
    case 'python': return maskNonCode(content, 'python');
    case 'ruby': return maskNonCode(content, 'ruby');
    case 'swift': return maskNonCode(content, 'swift');
    case 'javascript': case 'typescript': return maskNonCode(content, 'javascript');
    case 'rust': return maskNonCode(content, 'rust');
    case 'cpp': return maskNonCode(content, 'cpp');
    case 'csharp': return maskNonCode(content, 'csharp');
    case 'php': return maskNonCode(content, 'mixed');
    default: return maskNonCode(content, 'c-like');
  }
}
