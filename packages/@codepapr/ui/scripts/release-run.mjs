#!/usr/bin/env node

import process from 'node:process';
import { log } from 'node:console';
import { spawn } from 'node:child_process';
import { fileURLToPath, URL } from 'node:url';
import { runTauriCli, sanitizeSpawnEnv } from './tauri-cli.mjs';

// Tauri's beforeBuildCommand builds the workspace, sidecar and frontend.
// Launch directly from Cargo's output so the runtime resources stay adjacent.
const mac = process.platform === 'darwin';
const args = mac ? ['build', '--bundles', 'app'] : ['build', '--no-bundle'];
const launchPath = await runTauriCli(args, { launch: true });
log(`[release-run] Launching ${launchPath}...`);
await new Promise((resolve, reject) => {
  const child = spawn(mac ? 'open' : launchPath, mac ? ['-n', launchPath] : [], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: sanitizeSpawnEnv(process.env),
    stdio: 'inherit',
  });
  child.on('error', reject);
  child.on('exit', (code, signal) => {
    if (code === 0) resolve();
    else reject(new Error(`Desktop launch exited with ${signal ?? code}`));
  });
});
