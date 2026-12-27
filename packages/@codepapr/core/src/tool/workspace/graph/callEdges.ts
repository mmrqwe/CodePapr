import type { ProjectGraphFileInput, ProjectGraphFileContent, ProjectGraphEdge } from './graphTypes';
import type { FileModuleContext, ProjectGraphSymbolCandidate } from './moduleContext';
import { callsByLine } from './callTargets';
import { countFunctionLines, countFunctionLinesIndentBased, isIndentationBasedLanguage } from './codeMetrics';
import { isCallableSymbolKind } from './graphSymbols';
import { maskNonCode } from './codeMask';
import { languageFromPath, detectLanguage } from './graphLanguage';
import type { SymbolResolver } from './symbolResolver';

export function buildCallEdges(
  edges: ProjectGraphEdge[],
  seenEdges: Set<string>,
  candidatesByPath: Map<string, ProjectGraphSymbolCandidate[]>,
  resolver: SymbolResolver,
  candidatesByQualifiedName: Map<string, ProjectGraphSymbolCandidate[]>,
  files: ProjectGraphFileInput[],
  fileContents: ReadonlyMap<string, ProjectGraphFileContent>,
  moduleContexts: Map<string, FileModuleContext>,
  maxEdges: number,
  semanticEdgeCount: { value: number },
) {
  for (const file of files) {
    if (semanticEdgeCount.value >= maxEdges) break;
    const content = fileContents.get(file.path)?.content;
    if (!content) continue;

    const functions = (candidatesByPath.get(file.path) ?? []).filter(c => isCallableSymbolKind(c.symbol.kind));
    if (!functions.length) continue;

    const language = detectLanguage(file.path, file.language);
    const indented = isIndentationBasedLanguage(file.path, file.language);
    const style = language === 'rust' || language === 'cpp' || language === 'csharp'
      ? language : indented ? 'python' : ['typescript', 'javascript'].includes(language) ? 'javascript' : 'c-like';
    const lines = maskNonCode(content, style).split(/\r?\n/);
    const targets = callsByLine(lines, language);
    const moduleContext = moduleContexts.get(file.path);
    for (const func of functions) {
      const start = func.symbol.line;
      const { endLine, character, endCharacter } = func.symbol;
      const count = endLine && endLine >= start && endLine <= lines.length
        ? endLine - start + 1
        : indented ? countFunctionLinesIndentBased(lines, start) : countFunctionLines(lines, start);
      for (let line = start; line < start + Math.max(1, count); line++) {
        const calls = targets.get(line);
        if (!calls) continue;
        let first = 0;
        if (line === start && character != null) {
          let high = calls.length;
          while (first < high) {
            const mid = (first + high) >>> 1;
            if (calls[mid].column < character) first = mid + 1;
            else high = mid;
          }
        }
        for (let i = first; i < calls.length; i++) {
          const call = calls[i];
          if (line === endLine && endCharacter != null && call.column >= endCharacter) break;
          if (semanticEdgeCount.value >= maxEdges) return;
          if (line === start && call.name === func.symbol.name && !call.receiver) continue;
          const receiver = call.receiver;
          const base = receiver === 'super' || (receiver === 'base' && language === 'csharp');
          const current = base || receiver === 'this' || receiver === 'self' || receiver === 'cls';
          const implicit = !receiver && ['java', 'swift', 'csharp', 'cpp'].includes(language);
          const owner = (current || implicit) && func.symbol.containerName;
          const member = owner ? resolver.memberCall(file.path, owner, call.name, base) : undefined;
          const target = member !== undefined ? member : resolveCallTarget(
            call.name, receiver, file.path, resolver, candidatesByQualifiedName, moduleContext,
          );
          if (!target || target.id === func.id || !isCallableSymbolKind(target.symbol.kind)) continue;
          const id = `calls:${func.id}->${target.id}`;
          if (seenEdges.has(id)) continue;
          seenEdges.add(id);
          const label = call.receiver ? call.receiver + '.' + call.name : call.name;
          edges.push({ id, kind: 'calls', from: func.id, to: target.id, label, line, character: call.column });
          semanticEdgeCount.value++;
        }
      }
    }
  }
}

function resolveCallTarget(
  name: string,
  receiver: string | undefined,
  callerPath: string,
  resolver: SymbolResolver,
  globalNames: ReadonlyMap<string, ProjectGraphSymbolCandidate[]>,
  module?: FileModuleContext,
): ProjectGraphSymbolCandidate | null {
  if (receiver) {
    const namespace = module?.importedNamespaces.get(receiver);
    if (namespace?.packageExports) return namespace.packageExports.get(name) ?? null;
    if (namespace?.targetPath) return resolver.exported(namespace.targetPath, name);
    const bindings = module?.importedSymbols.get(receiver);
    if (bindings?.length) {
      const imported = resolver.binding(bindings, receiver);
      if (!imported) return null;
      return resolver.localCall(imported.path, imported.symbol.name + '.' + name) ?? null;
    }
  } else {
    const bindings = module?.importedSymbols.get(name);
    if (bindings) return resolver.binding(bindings, name);
  }

  const qualified = receiver ? receiver + '.' + name : name;
  const local = resolver.localCall(callerPath, qualified);
  if (local !== undefined) return local;

  const language = languageFromPath(callerPath);
  if (['typescript', 'javascript', 'python', 'rust', 'go'].includes(language)) return null;
  // A qualified call never falls through to an unrelated bare name.
  const matches = (globalNames.get(qualified.toLowerCase()) ?? []).filter(candidate =>
    candidate.qualifiedName === qualified && isCallableSymbolKind(candidate.symbol.kind)
    && languageFromPath(candidate.path) === language,
  );
  return matches.length === 1 ? matches[0] : null;
}
