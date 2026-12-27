import { fileURLToPath } from 'node:url';

// Dev and standalone sidecar builds also run on fresh checkouts, before
// the workspace packages have a dist. Keep both entry points in sync.
export const workspaceSources = Object.fromEntries(
  ['types', 'common', 'core', 'api', 'editor'].map((name) => [
    '@codepapr/' + name,
    fileURLToPath(new URL('../packages/@codepapr/' + name + '/src/index.ts', import.meta.url)).replaceAll('\\', '/'),
  ])
);
