import { defineConfig } from '@playwright/test';
import dev from './playwright.config';

const port = Number(process.env.CODEPAPR_E2E_PORT ?? 24122);
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  ...dev,
  outputDir: 'test-results/dist',
  // Only tests that drive the rendered app without importing Vite source modules.
  testMatch: [
    '**/startup.production.ts',
    '**/shell-languages.e2e.ts',
    '**/{app-boot,app-market,character-assets,desktop-use,model-profiles,onboarding}.e2e.ts',
    '**/{chat-goal,chat-history,chat-media,chat-queue,chat-questions,chat-reset,editor-links}.e2e.ts',
    '**/{default-workspace,exit-drafts,knowledge-graph,papr-windows,recovery,search-keyboard,settings-keyboard,workspace-review}.e2e.ts',
  ],
  workers: 1,
  use: { ...dev.use, baseURL },
  webServer: {
    command: `npm run preview -- --host 127.0.0.1 --port ${port} --strictPort${process.env.CODEPAPR_LITE === '1' ? ' --mode lite' : ''}`,
    url: baseURL,
    reuseExistingServer: false,
  },
});
