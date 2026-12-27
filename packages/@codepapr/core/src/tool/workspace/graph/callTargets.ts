interface CallTarget {
  name: string;
  receiver?: string;
  column: number;
}

// Only exclude bare syntax. Methods named map, print, go or copy are ordinary
// calls, including in languages where these names are also builtins.
const CONTROL = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'throw', 'new', 'else', 'do', 'try']);

function nextCode(line: string, offset: number): number {
  while (offset < line.length && /\s/.test(line[offset])) offset++;
  return offset;
}

function followedByCall(line: string, end: number, language: string): boolean {
  let i = nextCode(line, end);
  if (line.startsWith('?.', i)) i = nextCode(line, i + 2);
  if (line[i] === '(') return true;
  if (language === 'rust' && line.startsWith('::<', i)) i += 2;
  const [open, close] = language === 'go' ? ['[', ']'] : ['<', '>'];
  if (line[i] !== open) return false;
  // Require a balanced type-argument list and a call. Bound speculative work
  // for comparisons and partial expressions on a long generated line.
  let depth = 0;
  for (const limit = Math.min(i + 512, line.length); i < limit; i++) {
    if (line[i] === open) depth++;
    else if (line[i] === close && --depth === 0) return line[nextCode(line, i + 1)] === '(';
    else if (line[i] === ';') break;
  }
  return false;
}

/** Walk each masked line once, including nested calls and qualified paths. */
export function callsByLine(lines: readonly string[], language: string) {
  const calls = new Map<number, CallTarget[]>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.includes('(')) continue;
    let previousEnd = 0;
    let chainStart = 0;
    let unknownReceiver = false;
    for (const match of line.matchAll(/[\p{ID_Start}_$][\p{ID_Continue}$]*/gu)) {
      const start = match.index!;
      const name = match[0];
      const between = line.slice(previousEnd, start).trim();
      const qualified = /^(?:\.|\?\.|::|->)$/.test(between);
      if (!qualified) {
        chainStart = start;
        // A call on an expression such as get().run() has no static owner.
        unknownReceiver = /(?:\.|::|->)$/.test(between);
      }
      const receiverEnd = previousEnd;
      previousEnd = start + name.length;
      if (unknownReceiver || !followedByCall(line, previousEnd, language)) continue;
      const receiver = qualified ? line.slice(chainStart, receiverEnd).replace(/\s*(?:\?\.|\.|::|->)\s*/g, '.') : undefined;
      if (!receiver && CONTROL.has(name)) continue;
      const targets = calls.get(i + 1) ?? [];
      targets.push({ name, receiver, column: start });
      calls.set(i + 1, targets);
    }
  }
  return calls;
}
