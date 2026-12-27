import type { ProjectGraphSymbolInput } from './graphTypes';

export interface ModuleReference {
  kind: 'imports' | 'reexports';
  specifier: string;
  targetPath: string | readonly string[];
}

export interface ModuleBinding {
  targetPath: string;
  importedName?: string;
  /** Wildcards resolve references without declaring every member used. */
  wildcard?: boolean;
  namespace?: boolean;
  packageExports?: ReadonlyMap<string, ProjectGraphSymbolCandidate | null>;
}

export interface ModuleReexport {
  targetPath: string;
  star?: boolean;
  importedName?: string;
  localName?: string;
}

export interface FileModuleContext {
  references: ModuleReference[];
  importedSymbols: Map<string, ModuleBinding[]>;
  importedNamespaces: Map<string, ModuleBinding>;
  /** barrel `export *` / `export { a as b }` 再导出，供导入方穿透解析到源符号。 */
  reexports?: ModuleReexport[];
  /** 看起来是项目内导入（相对路径 / crate:: / mod 声明）但未能解析的数量。
   *  references 只记录解析成功的导入，质量指标需要它当分母的一部分，
   *  否则 importResolutionRate 结构性恒等于 1。外部包导入不计入。 */
  unresolvedLocalImports?: number;
}

export interface ProjectGraphSymbolCandidate {
  id: string;
  path: string;
  symbol: ProjectGraphSymbolInput;
  qualifiedName: string;
}

export function emptyModuleContext(): FileModuleContext {
  return { references: [], importedSymbols: new Map(), importedNamespaces: new Map() };
}

export function addImportedBinding(
  bindings: Map<string, ModuleBinding[]>,
  localName: string,
  binding: ModuleBinding
): void {
  const key = localName.trim();
  if (!key) {
    return;
  }

  const existing = bindings.get(key) ?? [];
  existing.push(binding);
  bindings.set(key, existing);
}
