import { defineConfig } from 'vitest/config';
import { sharedCoverageConfig, sharedTestExclude } from '../../../vitest.shared.ts';
import { workspaceSources } from '../../../scripts/workspace-sources.mjs';

export default defineConfig({
  resolve: { alias: workspaceSources },
  test: {
    exclude: [...sharedTestExclude],
    coverage: sharedCoverageConfig,
  },
});
