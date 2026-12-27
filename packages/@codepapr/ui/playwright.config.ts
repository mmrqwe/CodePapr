import { defineConfig, devices } from '@playwright/test';

// Keep browser fixtures separate from a running Tauri dev session. Windows
// may also reserve 1420 for a virtual network adapter.
const PORT = Number(process.env.CODEPAPR_E2E_PORT ?? 24120);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error('CODEPAPR_E2E_PORT must be an integer from 1 to 65535');
}
const BASE_URL = `http://localhost:${PORT}`;

export default defineConfig({
  testDir: './e2e',
  outputDir: 'test-results/dev',
  testMatch: /.*\.e2e\.ts$/,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 2 : 3,
  reporter: process.env.CI ? [['github'], ['list']] : [['list']],
  timeout: 30_000,

  use: {
    baseURL: BASE_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    actionTimeout: 10_000,
    navigationTimeout: 15_000,
  },

  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],

  webServer: {
    command: `npm run dev -- --port ${PORT}`,
    env: { CODEPAPR_E2E_NO_HMR: '1' },
    url: BASE_URL,
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
