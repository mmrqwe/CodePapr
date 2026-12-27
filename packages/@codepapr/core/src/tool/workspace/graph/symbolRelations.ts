import type { ProjectGraphSymbolInput } from './graphTypes';
import type { FileModuleContext, ProjectGraphSymbolCandidate } from './moduleContext';
import type { SymbolResolver } from './symbolResolver';
import { languageFromPath, type NormalizedLanguage } from './graphLanguage';
import { isTypeSymbolKind } from './graphSymbols';
import { collapseWhitespace, normalizeIdentifierKey, splitTopLevelList, stripGenericSections } from './graphUtils';

interface RelationTargetDescriptor {
  raw: string;
  simpleName: string;
  qualifiedName?: string;
}

interface SymbolRelationDescriptor {
  kind: 'extends' | 'implements';
  target: RelationTargetDescriptor;
}

function stripRelationDecorators(value: string): string {
  return collapseWhitespace(value)
    .replace(/\b(?:public|private|protected|internal|final|abstract|static|virtual|override|sealed|partial|new|readonly|open|friend)\b/gi, ' ')
    .replace(/^global::/i, '')
    .replace(/[?*&]+$/g, '')
    .replace(/\[\]/g, '')
    .trim();
}

function normalizeRelationTarget(raw: string): RelationTargetDescriptor | null {
  const withoutGenerics = stripGenericSections(stripRelationDecorators(raw))
    .replace(/\s+where\s+.+$/i, '')
    .replace(/\s*\{.*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!withoutGenerics) {
    return null;
  }

  const qualifiedName = withoutGenerics.replace(/\([^)]*\)$/g, '').trim();
  if (!qualifiedName) {
    return null;
  }

  const simpleName = qualifiedName.split(/\.|::/).pop()?.trim() ?? qualifiedName;
  if (!simpleName) {
    return null;
  }

  return {
    raw: collapseWhitespace(raw),
    simpleName,
    ...(qualifiedName !== simpleName ? { qualifiedName } : {}),
  };
}

function relationTargets(text: string): RelationTargetDescriptor[] {
  return splitTopLevelList(text)
    .map((item) => normalizeRelationTarget(item))
    .filter((item): item is RelationTargetDescriptor => item !== null);
}

export function extractSymbolRelations(symbol: ProjectGraphSymbolInput, language: NormalizedLanguage): SymbolRelationDescriptor[] {
  if (!isTypeSymbolKind(symbol.kind)) return [];
  // A bound inside <T extends Foo> is not a parent of the class.
  const signature = stripGenericSections(collapseWhitespace(symbol.signature)).split('{', 1)[0];
  const relations: SymbolRelationDescriptor[] = [];
  const add = (kind: SymbolRelationDescriptor['kind'], text?: string) => {
    if (text) for (const target of relationTargets(text)) relations.push({ kind, target });
  };
  if (language === 'python') {
    add('extends', signature.match(/\bclass\s+\w+\s*\((.+)\)/)?.[1]);
    return relations;
  }
  add('extends', signature.match(/\bextends\s+(.+?)(?=\b(?:implements|permits)\b|$)/)?.[1]);
  add(language === 'java' && symbol.kind === 'interface' ? 'extends' : 'implements',
    signature.match(/\bimplements\s+(.+?)(?=\bpermits\b|$)/)?.[1]);
  if (relations.length > 0) return relations;
  // A C++ class or struct can have several base classes. For Swift and
  // C# the actual target declaration decides whether this is conformance.
  const colon = signature.match(/\b(?:class|interface|record|struct|protocol|actor|enum)\b[^:]*:\s*(.+)$/)?.[1];
  add('extends', colon);
  return relations;
}

export function relationKind(
  language: NormalizedLanguage, source: string, target: string, declared: SymbolRelationDescriptor['kind'],
): SymbolRelationDescriptor['kind'] {
  if (language === 'csharp' && source !== 'interface' && target === 'interface') return 'implements';
  if (language === 'swift' && !['protocol', 'interface'].includes(source) && ['protocol', 'interface'].includes(target)) return 'implements';
  return declared;
}

function symbolNameMatches(candidate: ProjectGraphSymbolCandidate, targetName: string): boolean {
  return candidate.symbol.name === targetName || candidate.qualifiedName === targetName;
}

export function resolveRelatedSymbol(params: {
  sourcePath: string;
  relation: RelationTargetDescriptor;
  moduleContext: FileModuleContext | undefined;
  resolver: SymbolResolver;
  candidatesByPath: Map<string, ProjectGraphSymbolCandidate[]>;
  candidatesBySimpleName: Map<string, ProjectGraphSymbolCandidate[]>;
  candidatesByQualifiedName: Map<string, ProjectGraphSymbolCandidate[]>;
}): ProjectGraphSymbolCandidate | null {
  const {
    sourcePath,
    relation,
    moduleContext,
    resolver,
    candidatesByPath,
    candidatesBySimpleName,
    candidatesByQualifiedName,
  } = params;
  const sourceCandidates = candidatesByPath.get(sourcePath) ?? [];
  const relationQualifiedKey = normalizeIdentifierKey(relation.qualifiedName);
  const relationSimpleKey = normalizeIdentifierKey(relation.simpleName);

  if (relation.qualifiedName?.includes('.')) {
    const [alias, ...names] = relation.qualifiedName.split('.');
    const namespace = moduleContext?.importedNamespaces.get(alias);
    if (namespace?.packageExports) return namespace.packageExports.get(names.join('.')) ?? null;
    if (namespace && candidatesByPath.has(namespace.targetPath)) {
      return resolver.exported(namespace.targetPath, names.join('.'));
    }
  }

  // Constructors can share the name of their type. Never pick an arbitrary
  // symbol from a different package (or a different language) as a parent.
  const local = sourceCandidates.filter(candidate => isTypeSymbolKind(candidate.symbol.kind) &&
    (candidate.symbol.name === relation.simpleName || candidate.qualifiedName === relation.qualifiedName));
  if (local.length) return local.length === 1 ? local[0] : null;

  const binding = moduleContext?.importedSymbols.get(relation.simpleName)
    ?? moduleContext?.importedSymbols.get(relation.qualifiedName ?? '');
  if (binding?.length) {
    return resolver.binding(binding, relation.simpleName);
  }

  const language = languageFromPath(sourcePath);
  const matches = (candidates: ProjectGraphSymbolCandidate[], name: string) => candidates.filter(candidate => {
    if (!isTypeSymbolKind(candidate.symbol.kind) || !symbolNameMatches(candidate, name)) return false;
    const other = languageFromPath(candidate.path);
    return language === other || language === 'unknown' || other === 'unknown'
      || (['typescript', 'javascript'].includes(language) && ['typescript', 'javascript'].includes(other));
  });
  if (relationQualifiedKey && relation.qualifiedName) {
    const qualified = matches(candidatesByQualifiedName.get(relationQualifiedKey) ?? [], relation.qualifiedName);
    if (qualified.length) return qualified.length === 1 ? qualified[0] : null;
  }
  if (!relationSimpleKey) return null;
  const candidates = matches(candidatesBySimpleName.get(relationSimpleKey) ?? [], relation.simpleName);
  if (candidates.length === 1) return candidates[0];
  const exported = candidates.filter(candidate => candidate.symbol.exported);
  return exported.length === 1 ? exported[0] : null;
}
