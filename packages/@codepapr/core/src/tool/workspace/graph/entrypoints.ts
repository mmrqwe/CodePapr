import type { ProjectGraphFileInput, ProjectGraphSymbolInput } from './graphTypes';
import { normalizeGraphPath as normalizePath } from './graphUtils';
import { basenameWithoutExtension } from './importPaths';

const ENTRYPOINT_FILE_NAMES = new Set([
  'main',
  'index',
  'app',
  'program',
  'server',
  'client',
  'entry',
  'bootstrap',
  'cli',
  'controls',
]);

const ENTRYPOINT_SYMBOL_NAMES = new Set([
  'main',
  'boot',
  'bootstrap',
  'start',
  'run',
  'render',
  'createapp',
  'createclient',
  'createserver',
  'program',
  'app',
  'cli',
  '_ready',
  '_entertree',
  '_process',
  '_physicsprocess',
  '_input',
  '_unhandledinput',
]);

export function fileHasEntrypointBootstrapEvidence(file: ProjectGraphFileInput, content?: string): boolean {
  const normalizedPath = normalizePath(file.path).toLowerCase();
  const fileName = basenameWithoutExtension(normalizedPath);
  if (ENTRYPOINT_FILE_NAMES.has(fileName)) {
    return true;
  }
  const normalizedContent = content ?? '';
  return (
    /require\.main\s*===\s*module/.test(normalizedContent) ||
    /import\.meta\.main/.test(normalizedContent) ||
    /createRoot\(|ReactDOM\.render\(|\.listen\(/.test(normalizedContent) ||
    /:\s*(Node|Control|Node2D|Node3D|CanvasItem|SceneTree)\b/.test(normalizedContent) ||
    /\b(GD\.Print|GetTree|GetNode|_Ready\s*\()/.test(normalizedContent) ||
    /\b(Host\.CreateDefaultBuilder|Application\.Run|Build\(\)\.RunAsync)/.test(normalizedContent)
  );
}

export function symbolLooksLikeNamedEntrypoint(symbol: ProjectGraphSymbolInput): boolean {
  const name = symbol.name.trim().toLowerCase();
  return ENTRYPOINT_SYMBOL_NAMES.has(name) || name === 'main';
}

export function symbolEntryPointScore(symbol: ProjectGraphSymbolInput): number {
  const name = symbol.name.trim().toLowerCase();
  let score = 0;

  if (ENTRYPOINT_SYMBOL_NAMES.has(name)) {
    score += 40;
  }
  if (symbol.exported) {
    score += 15;
  }
  if (symbol.kind === 'function' || symbol.kind === 'method') {
    score += 10;
  }
  if (/export\s+default/i.test(symbol.signature)) {
    score += 12;
  }
  if (name === 'main') {
    score += 20;
  }

  return score;
}

export function fileEntryPointScore(file: ProjectGraphFileInput, content?: string): number {
  const normalizedPath = normalizePath(file.path).toLowerCase();
  const fileName = basenameWithoutExtension(normalizedPath);
  const depth = normalizedPath.split('/').length;
  let score = 0;

  if (ENTRYPOINT_FILE_NAMES.has(fileName)) {
    score += 60;
  }
  if (/\/(src|app|server|client)\//.test(normalizedPath)) {
    score += 10;
  }
  if (depth <= 2) {
    score += 8;
  }
  let bestSymbolScore = 0;
  for (const symbol of file.symbols) {
    bestSymbolScore = Math.max(bestSymbolScore, Math.min(35, symbolEntryPointScore(symbol)));
  }
  score += bestSymbolScore;

  const normalizedContent = content ?? '';
  if (/require\.main\s*===\s*module/.test(normalizedContent) || /import\.meta\.main/.test(normalizedContent)) {
    score += 35;
  }
  if (/createRoot\(|ReactDOM\.render\(|\.listen\(/.test(normalizedContent)) {
    score += 18;
  }
  if (/:\s*(Node|Control|Node2D|Node3D|CanvasItem|SceneTree)\b/.test(normalizedContent)) {
    score += 25;
  }
  if (/\b(GD\.Print|GetTree|GetNode|_Ready\s*\()/.test(normalizedContent)) {
    score += 15;
  }
  if (/\b(Host\.CreateDefaultBuilder|Application\.Run|Build\(\)\.RunAsync)/.test(normalizedContent)) {
    score += 25;
  }

  return score;
}
