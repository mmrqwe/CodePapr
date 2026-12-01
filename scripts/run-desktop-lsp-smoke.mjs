import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';

const cargoArgs = [
  'test',
  '-p',
  'codepapr-core',
  '--locked',
  'lsp_smoke_',
  '--',
  '--nocapture',
  '--test-threads=1',
  '--include-ignored',
];

const env = { ...process.env, CODEPAPR_ENABLE_MANAGED_LSP_DOWNLOAD_IN_TESTS: '1' };
if (process.platform === 'win32') {
  const targetDir = process.env.CARGO_TARGET_DIR || 'target';
  const bundledClangd = [
    resolve(targetDir, 'debug/_up_/generated/lsp-tools/clangd/bin'),
    resolve(targetDir, 'release/_up_/generated/lsp-tools/clangd/bin'),
    resolve('packages/@codepapr/ui/src-tauri/generated/lsp-tools/clangd/bin'),
  ].find((directory) => existsSync(join(directory, 'clangd.exe')));
  if (bundledClangd) {
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
    env[pathKey] = [bundledClangd, env[pathKey]].filter(Boolean).join(delimiter);
  }
}

const child = spawn('cargo', cargoArgs, {
  cwd: process.cwd(),
  env,
  stdio: 'inherit',
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});

child.on('error', (error) => {
  console.error(`failed to run cargo LSP smoke tests: ${error.message}`);
  process.exit(1);
});
