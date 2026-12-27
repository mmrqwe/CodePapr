export type NormalizedLanguage =
  | 'typescript'
  | 'javascript'
  | 'python'
  | 'rust'
  | 'go'
  | 'java'
  | 'csharp'
  | 'cpp'
  | 'swift'
  | 'ruby'
  | 'php'
  | 'kotlin'
  | 'dart'
  | 'unknown';

export function normalizeLanguage(language?: string): NormalizedLanguage {
  if (!language) return 'unknown';
  const lower = language.toLowerCase();
  if (lower.includes('typescript') || lower.includes('tsx')) return 'typescript';
  if (lower.includes('javascript') || lower.includes('jsx')) return 'javascript';
  if (lower.includes('python')) return 'python';
  if (lower.includes('rust')) return 'rust';
  if (lower.includes('go')) return 'go';
  if (lower.includes('java')) return 'java';
  if (lower.includes('c#') || lower.includes('csharp')) return 'csharp';
  if (lower.includes('c / c++') || lower.includes('c++') || lower.includes('cpp')) return 'cpp';
  if (lower.includes('swift')) return 'swift';
  if (lower.includes('ruby')) return 'ruby';
  if (lower.includes('php')) return 'php';
  if (lower.includes('kotlin')) return 'kotlin';
  if (lower.includes('dart')) return 'dart';
  return 'unknown';
}

export function languageFromPath(path: string): NormalizedLanguage {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'ts': case 'tsx': case 'mts': case 'cts': return 'typescript';
    case 'js': case 'jsx': case 'mjs': case 'cjs': return 'javascript';
    case 'py': return 'python';
    case 'rs': return 'rust';
    case 'go': return 'go';
    case 'java': return 'java';
    case 'cs': return 'csharp';
    case 'c': case 'cc': case 'cpp': case 'cxx': case 'h': case 'hh': case 'hpp': case 'hxx': return 'cpp';
    case 'swift': return 'swift';
    case 'rb': return 'ruby';
    case 'php': return 'php';
    case 'kt': case 'kts': return 'kotlin';
    case 'dart': return 'dart';
    default: return 'unknown';
  }
}

export function detectLanguage(path: string, language?: string): NormalizedLanguage {
  const fromLabel = normalizeLanguage(language);
  if (fromLabel !== 'unknown') return fromLabel;
  return languageFromPath(path);
}
