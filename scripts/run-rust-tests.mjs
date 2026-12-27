#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const native = process.argv.includes('--native');
if (native && process.platform !== 'win32') {
  throw new Error('Native desktop smoke tests require Windows and WebView2.');
}

const repo = fileURLToPath(new URL('../', import.meta.url));
const target = join(repo, 'target');
mkdirSync(target, { recursive: true });
const home = mkdtempSync(join(target, 'rust-tests-'));
try {
  // Keep the real HOME for Cargo and rustup. Route app state into a private
  // directory, leaving temp_dir() outside this Git repository for Git tests.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(?:CODEPAPR_|GIT_|.*_API_KEY$|NODE_OPTIONS$|NODE_PATH$)/i.test(name)
  ));
  env.CODEPAPR_TEST_HOME = home;
  env.CODEPAPR_SETTINGS_VAULT_DIR = join(home, 'vault');
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = join(home, 'gitconfig');
  const args = native
    ? ['-p', 'codepapr', '--features', 'custom-protocol', '--bin', 'codepapr',
      'native_smoke::desktop_boot_and_exit', '--', '--exact', '--ignored', '--nocapture', '--test-threads=1']
    : ['--workspace', '--no-fail-fast'];
  const result = spawnSync('cargo', ['test', '--locked', ...args], { cwd: repo, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
