import type { WorkspaceProjectGraphResult } from '../../projectGraph';
import { getExtension, normalizeGraphPath } from './graphUtils';
import { buildCodeMask, jsModulePattern, maskNonCode } from './codeMask';

export function occupiedPaths(graph: WorkspaceProjectGraphResult, contents?: Record<string, unknown>) {
  const paths = [...Object.keys(contents ?? {}), ...graph.files.map(file => file.path)];
  for (const node of graph.nodes) {
    if (node.kind === 'file') paths.push(node.path);
  }
  return new Set(paths.map(path => normalizeGraphPath(path).toLowerCase()));
}

export function moveTarget(sourcePath: string, name: string, occupied: Set<string>): string | null {
  const ext = getExtension(sourcePath);
  const fileName = name.replace(/[^\p{L}\p{N}_]/gu, '_');
  const base = ext === 'java' ? fileName : fileName.toLowerCase();
  const target = sourcePath.slice(0, sourcePath.lastIndexOf('/') + 1) + base + '.' + ext;
  return !base || occupied.has(target.toLowerCase()) ? null : target;
}

/** The extracted file is beside the source. Keep the actual bindings,
 *  including aliases, instead of inventing a wildcard import. */
export function importsForDefinition(source: string, definition: string, ext: string): string[] {
  const style = ext === 'py' ? 'python' : 'c-like';
  const used = new Set(maskNonCode(definition, style).match(/[\p{ID_Continue}$]+/gu));
  const needed = (clause: string) => /(?:^|\s)\*/.test(clause) ||
    (clause.match(/[\p{ID_Continue}$]+/gu) ?? []).some(name => used.has(name));
  const imports: string[] = [];
  if (/^[cm]?[jt]sx?$/.test(ext)) {
    const code = buildCodeMask(source, style);
    for (const match of source.matchAll(jsModulePattern())) {
      if (code[match.index] && match[1] === 'import' && needed(match[2])) imports.push(match[0] + ';');
    }
    return imports;
  }
  for (const line of source.split(/\r?\n/)) {
    if (/^package\s/.test(line) || (/^(?:import|from|use|using)\s/.test(line) && needed(line))) {
      imports.push(line);
    }
  }
  return imports;
}

export function relativeModulePath(from: string, to: string): string {
  const dir = from.split('/').slice(0, -1);
  const target = to.replace(/\.\w+$/, '').split('/');
  let common = 0;
  while (common < dir.length && common < target.length - 1 && dir[common] === target[common]) common++;
  return ('../'.repeat(dir.length - common) || './') + target.slice(common).join('/');
}
