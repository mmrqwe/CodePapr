import { maskNonCode } from './codeMask';
import { stripGenericSections } from './graphUtils';
import type { StructuralSymbol } from './graphTypes';

type Language = 'java' | 'csharp' | 'cpp' | 'swift';
type Frame = { kind: 'type'; name: string } | { kind: 'namespace' | 'body' };
type Declaration = Pick<StructuralSymbol, 'name' | 'kind' | 'containerName'>;

const CONTROL = /^(?:if|else|for|foreach|while|do|switch|catch|using|lock|fixed|unchecked|checked|return|throw|yield|try|finally|new|await|this|base|super|case|delete|sizeof|static_assert)\b/;
const MODIFIERS = /^(?:(?:public|private|protected|internal|fileprivate|open|static|final|abstract|sealed|non-sealed|partial|readonly|unsafe|virtual|override|async|extern|synchronized|native|indirect|mutating|nonmutating|convenience|required|inline|constexpr|explicit|friend|consteval|constinit|mutable)\s+)+/;

function removeAttributes(line: string, language: Language): string {
  switch (language) {
    case 'csharp': return line.replace(/^(?:\[[^\]]+\]\s*)+/, '');
    case 'cpp': return line.replace(/^(?:(?:public|private|protected):\s*)?(?:template\s*<[^>]+>\s*)?/, '');
    default: return line.replace(/^(?:@[\w.]+(?:\([^)]*\))?\s*)+/, '');
  }
}

function member(line: string, language: Language, owner?: string): Declaration | undefined {
  if (CONTROL.test(line) || line.startsWith('#')) return;
  if (language === 'swift') {
    const fn = line.match(/^(?:class\s+)?func\s+([\p{ID_Continue}]+)\s*[<(]/u);
    if (fn) return { name: fn[1], kind: owner ? 'method' : 'function', containerName: owner };
    if (owner && /^init[!?]?\s*\(/.test(line)) return { name: 'init', kind: 'constructor', containerName: owner };
    return;
  }
  if (language === 'csharp' && owner && /\{[^}]*\bget\b/.test(line)) {
    const property = line.match(/^[^({;=]+\s+([\p{ID_Continue}]+)\s*\{/u);
    if (property) return { name: property[1], kind: 'property', containerName: owner };
  }
  const paren = line.indexOf('(');
  if (paren <= 0 || !line.includes(')', paren)) return;
  const prefix = stripGenericSections(line.slice(0, paren)).trim();
  if (/[={};.]/.test(prefix)) return;
  const nameMatch = prefix.match(/(~?[\p{ID_Start}_$][\p{ID_Continue}$]*)$/u);
  if (!nameMatch) return;
  const name = nameMatch[1];
  const before = prefix.slice(0, nameMatch.index).trim();
  const qualifiedOwner = language === 'cpp' ? before.match(/(\w+)::$/)?.[1] : undefined;
  const containerName = qualifiedOwner ?? owner;
  if (containerName && name === containerName) return { name, kind: 'constructor', containerName };
  if (language === 'cpp' && containerName && name === '~' + containerName) {
    return { name, kind: 'method', containerName };
  }
  // A bare identifier followed by parentheses is a call, not a declaration.
  if (!before || CONTROL.test(before) || CONTROL.test(name)) return;
  return { name, kind: containerName ? 'method' : 'function', containerName };
}

/** Only inspect declarations at file, namespace and type scope. Delay a
 * frame until its opening brace so Allman layout and empty bodies work too. */
export function extractBraceSymbols(content: string, language: Language): StructuralSymbol[] {
  const symbols: StructuralSymbol[] = [];
  const stack: Frame[] = [];
  let pending: Frame | undefined;
  const style = language === 'csharp' || language === 'cpp' ? language : 'c-like';
  const lines = maskNonCode(content, style).split(/\r?\n/);

  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const scope = stack.at(-1);
    if (scope?.kind !== 'body') {
      const owner = scope?.kind === 'type' ? scope.name : undefined;
      const declaration = removeAttributes(line, language).replace(MODIFIERS, '');
      const type = declaration.match(/^(class(?!\s+func\b)|interface|record(?:\s+(?:struct|class))?|struct|enum(?:\s+class)?|protocol|actor|extension)\s+([\p{ID_Continue}$]+)/u);
      let symbol: Declaration | undefined;
      if (type) {
        pending = { kind: 'type', name: type[2] };
        const kind = type[1].split(/\s+/, 1)[0];
        if (kind !== 'extension') symbol = { name: type[2], kind, containerName: owner };
      } else if (/^namespace\b/.test(declaration)) {
        pending = { kind: 'namespace' };
      } else {
        symbol = member(declaration, language, owner);
        if (symbol) pending = { kind: 'body' };
      }
      if (symbol) {
        symbols.push({
          ...symbol, signature: line.split(/[;{]/, 1)[0].trimEnd(), line: index + 1,
          exported: !/\b(?:private|fileprivate)\b/.test(line.split('{', 1)[0].split(':', 1)[0]),
          ...(/\basync\b/.test(line) ? { async: true } : {}),
        });
      }
    }
    for (const ch of line) {
      if (ch === '{') {
        stack.push(pending ?? { kind: 'body' });
        pending = undefined;
      } else if (ch === '}') {
        stack.pop();
        pending = undefined;
      } else if (ch === ';') {
        pending = undefined;
      }
    }
  }
  return symbols;
}
