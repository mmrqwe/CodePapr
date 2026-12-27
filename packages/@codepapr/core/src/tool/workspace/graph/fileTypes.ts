import type { ProjectGraphFileType } from '../../projectGraph';
import { normalizeGraphPath as normalizePath } from './graphUtils';

export function isTestFile(path: string): boolean {
  return /(?:^|[\\/])(?:__tests?__|tests?|specs?)[\\/]/i.test(path)
    || /(?:^|[\\/])test[._]|[._](?:test|spec)\.\w+$/i.test(path);
}

export function classifyFileType(path: string): ProjectGraphFileType {
  const normalized = normalizePath(path).toLowerCase();
  const filename = normalized.slice(normalized.lastIndexOf('/') + 1);

  if (
    normalized.includes('/.github/workflows/') ||
    normalized.includes('/.gitlab-ci') ||
    filename === 'jenkinsfile' ||
    filename.startsWith('jenkinsfile') ||
    normalized.startsWith('.github/workflows/')
  ) {
    return 'cicd';
  }

  if (
    filename.startsWith('dockerfile') ||
    filename === 'docker-compose.yml' ||
    filename === 'docker-compose.yaml' ||
    filename === '.dockerignore'
  ) {
    return 'docker';
  }

  if (
    filename.endsWith('.sql') ||
    normalized.includes('/migrations/') ||
    normalized.includes('/migration/')
  ) {
    return 'sql';
  }

  if (
    filename.endsWith('.md') ||
    filename.endsWith('.mdx') ||
    filename === 'readme' ||
    filename.startsWith('readme.') ||
    filename === 'changelog' ||
    filename.startsWith('changelog.') ||
    filename === 'contributing' ||
    filename.startsWith('contributing.')
  ) {
    return 'doc';
  }

  if (isTestFile(normalized)) return 'test';

  if (
    filename.endsWith('.json') ||
    filename.endsWith('.yaml') ||
    filename.endsWith('.yml') ||
    filename.endsWith('.toml') ||
    filename.startsWith('.env') ||
    filename === '.env' ||
    filename === '.eslintrc' ||
    filename.startsWith('.eslintrc') ||
    filename === '.prettierrc' ||
    filename.startsWith('.prettierrc') ||
    filename.startsWith('tsconfig') ||
    filename.startsWith('jsconfig') ||
    filename.startsWith('.babelrc') ||
    filename.startsWith('.npmrc') ||
    filename.startsWith('.nvmrc') ||
    filename.startsWith('package') ||
    filename.startsWith('vite.config') ||
    filename.startsWith('webpack.config') ||
    filename.startsWith('rollup.config') ||
    filename.startsWith('tailwind.config') ||
    filename.startsWith('postcss.config') ||
    filename.startsWith('.gitignore') ||
    filename.startsWith('.dockerignore') ||
    filename.startsWith('.editorconfig') ||
    filename.endsWith('.config.ts') ||
    filename.endsWith('.config.js') ||
    filename.endsWith('.config.mjs') ||
    filename.endsWith('.config.mts')
  ) {
    return 'config';
  }

  return 'source';
}
