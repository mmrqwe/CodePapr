import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { sharedCoverageConfig, sharedTestExclude } from '../../../vitest.shared.ts';
import { workspaceSources } from '../../../scripts/workspace-sources.mjs';

const tauriDebugRaw = process.env.TAURI_ENV_DEBUG ?? process.env.TAURI_DEBUG;
const isTauriDebug = tauriDebugRaw === 'true' || tauriDebugRaw === '1';

export default defineConfig(({ command, mode }) => ({
  plugins: [react()],
  resolve: { alias: {
    ...(command === 'serve' ? workspaceSources : {}),
    ...(mode === 'lite' ? {
      './monacoLanguageServices': fileURLToPath(new URL('./src/components/monacoLanguageServices.lite.ts', import.meta.url)),
    } : {}),
  } },
  // 预扫描懒加载的编辑器动作，避免第一次打开文件时 Vite 重新打包并刷新整页。
  optimizeDeps: {
    include: [
      'monaco-editor/esm/vs/editor/editor.api',
      'monaco-editor/esm/vs/editor/contrib/find/browser/findController',
      'monaco-editor/esm/vs/editor/contrib/gotoSymbol/browser/goToCommands',
      'monaco-editor/esm/vs/editor/contrib/gotoSymbol/browser/link/goToDefinitionAtPosition',
      'monaco-editor/esm/vs/editor/contrib/hover/browser/hoverContribution',
    ],
  },
  clearScreen: false,
  server: {
    port: 24121,
    strictPort: true,
    // Tests drive a fixed session. A hot reload can close a dialog or reset a
    // mock runtime halfway through a browser interaction.
    hmr: process.env.CODEPAPR_E2E_NO_HMR === '1' ? false : undefined,
    watch: process.env.CODEPAPR_E2E_NO_HMR === '1' ? null : { ignored: ['**/src-tauri/**'] },
  },
  envPrefix: ['VITE_', 'TAURI_'],
  build: {
    outDir: mode === 'lite' ? 'dist-lite' : 'dist',
    // Tauri 2 CLI 注入 TAURI_ENV_PLATFORM / TAURI_ENV_DEBUG（值为 "true"/"false"
    // 字符串，必须显式比较；旧名仅作回退）
    target: (process.env.TAURI_ENV_PLATFORM ?? process.env.TAURI_PLATFORM) === 'windows'
      ? 'chrome105'
      : 'safari15',
    minify: isTauriDebug ? false : 'esbuild',
    sourcemap: isTauriDebug,
    chunkSizeWarningLimit: 4096,
    // Automatic splitting keeps shared preload helpers out of lazy Monaco,
    // TypeScript and graph modules. A forced vendor chunk pulls them into boot.
  },
  test: {
    exclude: [...sharedTestExclude],
    coverage: sharedCoverageConfig,
  },
}));
