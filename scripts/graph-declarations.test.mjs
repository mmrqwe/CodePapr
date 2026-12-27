// Optional repository-wide comparison. Run via npm run audit:graph.
// Parse as text only. No project sources are evaluated.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { extractStructuralSymbols } from '../packages/@codepapr/core/src/tool/workspace/graph/structuralSymbols.ts';

function label({ name, kind, line, containerName, exported }) {
  return [line, exported ? 'export' : '-', kind, containerName ?? '-', name].join(' ');
}

function callable(node) {
  return node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer));
}

// Compare the subset exposed by the fast map. Block-local functions,
// expression callbacks, values and computed names are not public map entries.
function compilerSymbols(source) {
  const symbols = [];
  function add(kind, node, exported, containerName) {
    const constructor = ts.isConstructorDeclaration(node);
    if (!constructor && (!node.name || !ts.isIdentifier(node.name))) return;
    const name = constructor ? 'constructor' : node.name.text;
    const start = (node.name ?? node).getStart(source);
    const line = source.getLineAndCharacterOfPosition(start).line + 1;
    symbols.push(label({ kind, name, line, exported, containerName }));
  }
  for (const statement of source.statements) {
    const exported = statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
    if (ts.isFunctionDeclaration(statement)) add('function', statement, exported);
    if (ts.isTypeAliasDeclaration(statement)) add('type', statement, exported);
    if (ts.isEnumDeclaration(statement)) add('enum', statement, exported);
    if (ts.isVariableStatement(statement)) {
      for (const item of statement.declarationList.declarations) {
        if (callable(item)) add('function', item, exported);
      }
    }
    if (ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement)) {
      add(ts.isClassDeclaration(statement) ? 'class' : 'interface', statement, exported);
      for (const member of statement.members) {
        if (ts.isMethodDeclaration(member) || ts.isMethodSignature(member) || ts.isConstructorDeclaration(member)
          || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member) || callable(member)) {
          add('method', member, false, statement.name?.text);
        }
      }
    }
  }
  return symbols.sort();
}

it('compares the offline graph with compiler declarations across all six workspaces', () => {
  const differences = [];
  let files = 0;
  let declarations = 0;
  for (const packageName of ['api', 'common', 'core', 'editor', 'types', 'ui']) {
    const root = join('packages', '@codepapr', packageName, 'src');
    for (const file of readdirSync(root, { recursive: true }).sort()) {
      if (!/\.[cm]?[jt]sx?$/.test(file) || /\.(test|spec|d)\./.test(file)) continue;
      const path = join(root, file);
      const text = readFileSync(path, 'utf8');
      const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest);
      const expected = compilerSymbols(source);
      const actual = extractStructuralSymbols(path, text).map(label).sort();
      files++;
      declarations += expected.length;
      if (expected.length === actual.length && expected.every((value, index) => actual[index] === value)) continue;
      differences.push({
        path,
        missing: expected.filter(name => !actual.includes(name)),
        extra: actual.filter(name => !expected.includes(name)),
        counts: [expected.length, actual.length],
      });
    }
  }
  console.log('Compared', declarations, 'declarations in', files, 'source files');
  expect(declarations).toBeGreaterThan(0);
  expect(differences).toEqual([]);
}, 60_000);
