import { maskNonCode } from './codeMask';
import type { StructuralSymbol } from './graphTypes';
import { collapseWhitespace } from './graphUtils';

interface Token {
  word: string;
  line: number;
  column: number;
  offset: number;
  close?: number;
}

const NAME = /^[\p{ID_Start}_$]/u;
const MODIFIER = /^(?:export|default|abstract|async|declare|public|private|protected|override|readonly|static|get|set)$/;
const TYPE = /^(?:class|interface|enum)$/;

// This fallback runs in the graph worker and CLI without a compiler. Pair
// delimiters once so methods on one line and signatures over many lines share
// the same body boundaries, even in files with CRLF or non-ASCII names.
function tokenize(code: string) {
  const tokens: Token[] = [];
  // Pair separately so an incomplete argument list cannot consume the
  // enclosing class/function brace while the user is typing.
  const parens: number[] = [];
  const braces: number[] = [];
  const brackets: number[] = [];
  let line = 1;
  let start = 0;
  for (const match of code.matchAll(/[\p{ID_Start}_$][\p{ID_Continue}$]*|=>|\r\n?|\n|\S/gu)) {
    const word = match[0];
    const offset = match.index!;
    if (word === '\n' || word[0] === '\r') {
      line++;
      start = offset + word.length;
      continue;
    }
    if (word === '{') braces.push(tokens.length);
    else if (word === '(') parens.push(tokens.length);
    else if (word === '[') brackets.push(tokens.length);
    else if (word === '}' || word === ')' || word === ']') {
      const open = (word === '}' ? braces : word === ')' ? parens : brackets).pop();
      if (open !== undefined) tokens[open].close = tokens.length;
    }
    tokens.push({ word, line, column: offset - start, offset });
  }
  return tokens;
}

export function extractJsTsStructuralSymbols(content: string): StructuralSymbol[] {
  const code = maskNonCode(content, 'javascript');
  const tokens = tokenize(code);
  const word = (i: number) => tokens[i]?.word ?? '';
  const after = (i: number) => (tokens[i]?.close ?? i) + 1;
  const symbols: StructuralSymbol[] = [];
  let owner: string | undefined;
  let ownerEnd = 0;

  function skipTypes(i: number) {
    if (word(i) !== '<') return i;
    let depth = 1;
    for (let n = i + 1; n < Math.min(i + 512, tokens.length); n = after(n)) {
      if (word(n) === '<') depth++;
      if (word(n) === '>' && --depth === 0) return n + 1;
    }
    return i;
  }

  function headerEnd(i: number, expected: string) {
    const limit = Math.min(tokens.length, i + 512);
    for (; i < limit; i = after(i)) {
      const text = word(i);
      if (text === expected || text === ';' || text === '}' || text === '{') break;
      if (text === '<') i = Math.max(i, skipTypes(i) - 1);
      if (word(i) === 'export') break;
    }
    return i;
  }

  function expressionEnd(i: number) {
    if (word(i) === '{') return after(i);
    const start = i;
    for (; i < tokens.length; i = after(i)) {
      const text = word(i);
      if (text === ';' || text === ',' || text === '}') break;
      if (i > start && tokens[i].line > tokens[i - 1].line && text !== '.' && text !== '?') break;
    }
    return i;
  }

  function skipField(nameAt: number) {
    if (!owner) return nameAt + 1;
    let i = nameAt + 1;
    while (i < ownerEnd && word(i) !== ';') {
      if (tokens[i].line !== tokens[i - 1].line && !/^(?:=|:|\.|\?)$/.test(word(i - 1))) break;
      i = Math.max(after(i), skipTypes(i));
    }
    return i;
  }

  for (let i = 0; i < tokens.length;) {
    if (i >= ownerEnd) owner = undefined;
    if (word(i) === '@') {
      i += 2;
      while (word(i) === '.') i += 2;
      if (word(i) === '(') i = after(i);
      continue;
    }
    const start = i;
    let exported = false;
    let async = false;
    while (MODIFIER.test(word(i)) && word(i + 1) !== '(') {
      if (word(i) === 'export') exported = true;
      if (word(i) === 'async') async = true;
      i++;
    }
    if (word(i) === 'const' && word(i + 1) === 'enum') i++;
    const keyword = word(i);
    const variable = /^(?:const|let|var)$/.test(keyword);
    const type = TYPE.test(keyword);
    const alias = keyword === 'type' && !owner;
    const fn = keyword === 'function' && !owner;

    let nameAt = i;
    if (type || variable || fn || alias) nameAt++;
    if ((owner || fn) && word(nameAt) === '*') nameAt++;
    const name = tokens[nameAt];
    if (!name || !NAME.test(name.word) || (!owner && nameAt === i)) {
      i = after(i);
      continue;
    }

    let cursor = skipTypes(nameAt + 1);
    let header: number;
    let end: number;
    let kind: string;
    if (type) {
      header = headerEnd(cursor, '{');
      end = word(header) === '{' ? after(header) : header;
      kind = keyword;
    } else if (alias) {
      header = cursor;
      end = cursor;
      kind = 'type';
    } else {
      let arrow = false;
      if (variable || (owner && (word(cursor) === '=' || word(cursor) === ':'))) {
        if (word(cursor) === ':') cursor = headerEnd(cursor, '=');
        if (word(cursor) !== '=') { i = skipField(nameAt); continue; }
        cursor++;
        if (word(cursor) === 'async' && word(cursor + 1) !== '=>') { async = true; cursor++; }
        if (word(cursor) === 'function') {
          cursor++;
          if (word(cursor) === '*') cursor++;
          if (NAME.test(word(cursor))) cursor++;
        } else arrow = true;
        cursor = skipTypes(cursor);
      }
      if (word(cursor) === '?') cursor++;
      if (word(cursor) !== '(' && !(arrow && NAME.test(word(cursor)))) {
        i = skipField(nameAt);
        continue;
      }
      cursor = after(cursor);
      if (word(cursor) === ':') cursor = headerEnd(cursor + 1, arrow ? '=>' : '{');
      if (arrow && word(cursor) !== '=>') { i = skipField(nameAt); continue; }
      kind = owner ? 'method' : 'function';
      header = arrow ? cursor + 1 : cursor;
      end = arrow ? expressionEnd(header) : word(header) === '{' ? after(header) : header;
    }

    const last = tokens[Math.max(nameAt, end - 1)];
    const signature = collapseWhitespace(code.slice(tokens[start].offset, tokens[header]?.offset));
    symbols.push({
      name: name.word, kind, signature, line: name.line, character: name.column,
      endLine: last.line, endCharacter: last.column + last.word.length, containerName: owner,
      exported, ...(async ? { async } : {}),
    });
    if (type && keyword !== 'enum' && word(header) === '{') {
      owner = name.word;
      ownerEnd = tokens[header].close ?? tokens.length;
      i = header + 1;
    } else i = Math.max(end, start + 1);
  }
  return symbols;
}
