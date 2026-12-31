#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { error as reportError, log, warn } from 'node:console';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');
const uiDir = path.resolve(repoRoot, 'packages/@codepapr/ui');

const BOOTSTRAP_ENV_KEY = 'CODEPAPR_DESKTOP_BOOTSTRAPPED';

function sanitizeSpawnEnv(env) {
  const nextEnv = { ...env };
  delete nextEnv.VSCODE_INSPECTOR_OPTIONS;

  const nodeOptions = typeof nextEnv.NODE_OPTIONS === 'string' ? nextEnv.NODE_OPTIONS : '';
  const sanitizedNodeOptions = nodeOptions
    .replace(/\s*--require\s+"[^"]*ms-vscode\.js-debug[^"]*bootloader\.js"/g, '')
    .replace(/\s*--require\s+'[^']*ms-vscode\.js-debug[^']*bootloader\.js'/g, '')
    .replace(/\s*--inspect-publish-uid(?:=\S+|\s+\S+)/g, '')
    .trim();

  if (sanitizedNodeOptions) {
    nextEnv.NODE_OPTIONS = sanitizedNodeOptions;
  } else {
    delete nextEnv.NODE_OPTIONS;
  }

  return nextEnv;
}

function uniquePaths(entries) {
  const seen = new Set();
  const ordered = [];
  for (const entry of entries) {
    if (!entry) {
      continue;
    }
    const normalized = process.platform === 'win32' ? entry.toLowerCase() : entry;
    if (seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    ordered.push(entry);
  }
  return ordered;
}

function prependToPath(dirPath) {
  if (!dirPath) {
    return;
  }
  const currentPath = typeof process.env.PATH === 'string' ? process.env.PATH : '';
  const segments = currentPath ? currentPath.split(path.delimiter) : [];
  process.env.PATH = uniquePaths([dirPath, ...segments]).join(path.delimiter);
}

function isExecutableFile(candidate) {
  try {
    if (!fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    // A stale mount or an inaccessible PATH entry must not hide later tools.
    return false;
  }
}

function* executablePaths(executable) {
  const pathExts = process.platform === 'win32'
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];
  const hasPathSeparator = executable.includes(path.sep) || (path.posix.sep !== path.sep && executable.includes(path.posix.sep));
  const candidateDirs = hasPathSeparator
    ? ['']
    : ((typeof process.env.PATH === 'string' ? process.env.PATH : '').split(path.delimiter).filter(Boolean));

  for (const entry of candidateDirs) {
    const dirPath = process.platform === 'win32' ? entry.replace(/^"(.+)"$/, '$1') : entry;
    const basePath = dirPath ? path.join(dirPath, executable) : executable;
    const candidates = process.platform === 'win32' && path.extname(basePath) === ''
      ? [basePath, ...pathExts.map((ext) => `${basePath}${ext}`)]
      : [basePath];

    yield* candidates;
  }
}

function resolveExecutable(executable) {
  for (const candidate of executablePaths(executable)) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function resolveNpmInvocation(args) {
  const npmCliCandidates = [
    typeof process.env.npm_execpath === 'string' ? process.env.npm_execpath : '',
    path.resolve(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
  ].filter(Boolean);
  const npmCliPath = npmCliCandidates.find((candidate) => fs.existsSync(candidate));

  if (npmCliPath) {
    return { command: process.execPath, args: [npmCliPath, ...args] };
  }

  const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  return {
    command: npmCommand,
    args,
    shell: process.platform === 'win32',
  };
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? repoRoot,
      stdio: options.stdio ?? 'inherit',
      shell: options.shell ?? false,
      env: sanitizeSpawnEnv(options.env ?? process.env),
    });

    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (signal) {
        reject(new Error(`${command} exited due to signal ${signal}`));
        return;
      }
      if ((code ?? 1) !== 0) {
        reject(new Error(`${command} ${args.join(' ')} failed with exit code ${code ?? 1}`));
        return;
      }
      resolve();
    });
  });
}

async function runNpm(args, cwd, envOverride) {
  const invocation = resolveNpmInvocation(args);
  await runCommand(invocation.command, invocation.args, {
    cwd,
    shell: invocation.shell,
    env: envOverride ?? process.env,
  });
}

async function downloadFileWindows(url, outputPath) {
  await runCommand('powershell.exe', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; Invoke-WebRequest -Uri '${url}' -OutFile '${outputPath.replace(/'/g, "''")}'`,
  ]);
}

// Concurrent bootstraps must never share an installer or a partially written download.
async function withInstaller(filename, action) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codepapr-bootstrap-'));
  const installer = path.join(dir, filename);
  try {
    await action(installer);
  } finally {
    try {
      if (fs.existsSync(installer)) fs.unlinkSync(installer);
      fs.rmdirSync(dir);
    } catch (error) {
      warn(`[desktop-workflow] Could not clean temporary installer at ${dir}: ${error.message}`);
    }
  }
}

function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function getInstalledPackageVersion(packageName) {
  const packageJsonPath = path.resolve(repoRoot, 'node_modules', packageName, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return null;
  }

  return readJsonFile(packageJsonPath).version ?? null;
}

async function ensureNodeDependencies() {
  const lockfilePath = path.resolve(repoRoot, 'package-lock.json');
  const locked = fs.existsSync(lockfilePath) ? readJsonFile(lockfilePath).packages : undefined;
  const requiredPackages = [
    'typescript',
    '@tauri-apps/cli',
    'eslint',
    'typescript-eslint',
    '@eslint/js',
  ];

  const stalePackages = requiredPackages.filter((packageName) => {
    const installedVersion = getInstalledPackageVersion(packageName);
    if (!installedVersion) {
      return true;
    }

    const lockedVersion = locked?.[`node_modules/${packageName}`]?.version;
    return Boolean(lockedVersion) && lockedVersion !== installedVersion;
  });

  if (stalePackages.length === 0) {
    return;
  }

  log(`[desktop-workflow] Installing workspace npm dependencies (${stalePackages.join(', ')} missing or stale)...`);
  await runNpm(['install'], repoRoot);
}

function resolveRustTool(name) {
  const binary = process.platform === 'win32' ? name + '.exe' : name;
  const home = process.env.CARGO_HOME || path.join(os.homedir(), '.cargo');
  const resolved = resolveExecutable(binary) ?? path.resolve(home, 'bin', binary);
  if (!isExecutableFile(resolved)) return null;
  prependToPath(path.dirname(resolved));
  return resolved;
}

async function runWithRetries(actionLabel, attempts, fn) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await fn();
      return;
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        warn(`[desktop-workflow] ${actionLabel} failed (attempt ${attempt}/${attempts}), retrying...`);
      }
    }
  }

  throw lastError;
}

async function hasUsableRustToolchain(toolchain) {
  const cargo = resolveRustTool('cargo');
  const rustc = resolveRustTool('rustc');
  if (!cargo || !rustc) {
    return false;
  }

  try {
    const env = toolchain ? { ...process.env, RUSTUP_TOOLCHAIN: toolchain } : process.env;
    await runCommand(cargo, ['-V'], { stdio: 'ignore', env });
    await runCommand(rustc, ['-vV'], { stdio: 'ignore', env });
    return true;
  } catch {
    return false;
  }
}

function stableToolchainName() {
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  if (process.platform === 'win32') return `stable-${arch}-pc-windows-msvc`;
  if (process.platform === 'darwin') return `stable-${arch}-apple-darwin`;
  return 'stable';
}

async function hasUsableDotnetSdk() {
  const command = process.platform === 'win32' ? 'dotnet.exe' : 'dotnet';
  const candidates = uniquePaths([
    ...executablePaths(command),
    process.env.DOTNET_ROOT && path.join(process.env.DOTNET_ROOT, command),
    process.platform === 'win32' && path.resolve(process.env.ProgramFiles || 'C:/Program Files', 'dotnet', 'dotnet.exe'),
    path.resolve(os.homedir(), '.dotnet', command),
    '/usr/local/share/dotnet/dotnet',
    '/opt/homebrew/share/dotnet/dotnet',
  ]);
  for (const binary of candidates) {
    if (!isExecutableFile(binary)) continue;
    // The bundled C# analyzer targets net8.0. A runtime-only dotnet cannot publish it.
    const usable = await new Promise(resolve => {
      execFile(binary, ['--version'], {
        cwd: repoRoot, env: sanitizeSpawnEnv(process.env), windowsHide: true, timeout: 15_000,
      }, (error, stdout) => resolve(!error && Number(/^(\d+)\./m.exec(stdout)?.[1]) >= 8));
    });
    if (usable) {
      prependToPath(path.dirname(binary));
      return true;
    }
  }
  return false;
}

async function installRustToolchain() {
  const initArgs = ['-y', '--no-modify-path', '--default-toolchain', 'none', '--profile', 'minimal'];
  if (process.platform === 'win32') {
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    return withInstaller('rustup-init.exe', async installer => {
      log('[desktop-workflow] Downloading rustup-init...');
      await downloadFileWindows(
        `https://static.rust-lang.org/rustup/dist/${arch}-pc-windows-msvc/rustup-init.exe`,
        installer,
      );
      await runCommand(installer, initArgs);
    });
  }

  if (process.platform === 'darwin') {
    const xcodeSelect = resolveExecutable('xcode-select');
    if (xcodeSelect) {
      try {
        await runCommand(xcodeSelect, ['-p'], { stdio: 'ignore' });
      } catch {
        log('[desktop-workflow] Requesting Xcode Command Line Tools installation...');
        try {
          await runCommand(xcodeSelect, ['--install']);
        } catch {
          // The installer may already be in progress.
        }
        throw new Error('Xcode Command Line Tools are required. Installation was triggered; rerun after it completes.');
      }
    }

    return withInstaller('rustup-init.sh', async installer => {
      log('[desktop-workflow] Downloading Rustup installer...');
      await runCommand('curl', ['-fsSL', 'https://sh.rustup.rs', '-o', installer]);
      await runCommand('sh', [installer, ...initArgs]);
    });
  }

  throw new Error(`Automatic Rust installation is not implemented for ${process.platform}.`);
}

async function installDotnetSdk() {
  const installDir = path.resolve(os.homedir(), '.dotnet');
  if (process.platform === 'win32') {
    await withInstaller('dotnet-install.ps1', async installer => {
      log('[desktop-workflow] Downloading .NET SDK installer...');
      await downloadFileWindows('https://dot.net/v1/dotnet-install.ps1', installer);
      await runCommand('powershell.exe', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installer,
        '-Channel', '10.0', '-InstallDir', installDir,
      ]);
    });
  } else if (process.platform === 'darwin') {
    await withInstaller('dotnet-install.sh', async installer => {
      log('[desktop-workflow] Downloading .NET SDK installer...');
      await runCommand('curl', ['-fsSL', 'https://dot.net/v1/dotnet-install.sh', '-o', installer]);
      await runCommand('bash', [installer, '--channel', '10.0', '--install-dir', installDir]);
    });
  } else {
    throw new Error(`Automatic .NET SDK installation is not implemented for ${process.platform}.`);
  }
  prependToPath(installDir);
}

async function ensureRustToolchain() {
  if (await hasUsableRustToolchain()) return;
  const pin = ['rust-toolchain.toml', 'rust-toolchain'].find(file => fs.existsSync(path.join(repoRoot, file)));
  if (process.env.RUSTUP_TOOLCHAIN || pin) {
    const source = process.env.RUSTUP_TOOLCHAIN ? 'RUSTUP_TOOLCHAIN' : pin;
    throw new Error(`Rust selected by ${source} is unavailable. Check cargo -V and rustc -vV with that toolchain, then retry.`);
  }

  let rustup = resolveRustTool('rustup');
  if (!rustup) {
    if (resolveRustTool('cargo') || resolveRustTool('rustc')) {
      throw new Error('Found an unusable Rust installation without rustup. Check PATH and CARGO_HOME or repair Rust before retrying.');
    }
    await installRustToolchain();
    rustup = resolveRustTool('rustup');
    if (!rustup) throw new Error('rustup was not found after installation. Check PATH and CARGO_HOME.');
  }

  const stable = stableToolchainName();
  if (!await hasUsableRustToolchain(stable)) {
    log(`[desktop-workflow] Installing ${stable} using rustup...`);
    try {
      await runWithRetries('Rust toolchain install', 3, () =>
        runCommand(rustup, ['toolchain', 'install', stable, '--profile', 'minimal']));
    } catch (error) {
      throw new Error(`${error.message}. Check network/proxy access to static.rust-lang.org and retry. Existing toolchains and downloads were left to rustup.`, { cause: error });
    }
    if (!await hasUsableRustToolchain(stable)) {
      throw new Error(`Rust is still unusable after installation. Check rustup show and PATH for ${stable} before retrying.`);
    }
  }
  // Scope the fallback to this build and its children, leaving other projects' defaults alone.
  log(`[desktop-workflow] Using ${stable} for this workflow.`);
  process.env.RUSTUP_TOOLCHAIN = stable;
}

async function ensureDotnetSdk() {
  if (await hasUsableDotnetSdk()) return;
  await installDotnetSdk();
  if (!await hasUsableDotnetSdk()) {
    throw new Error('.NET SDK 8 or later is still unavailable. Check dotnet --version and PATH before retrying.');
  }
}

function checkReleaseBinary() {
  if (process.platform !== 'win32') return;
  // Probe the configured release binary without truncation or writes.
  const target = process.env.CARGO_TARGET_DIR
    ? path.resolve(repoRoot, process.env.CARGO_TARGET_DIR)
    : path.join(repoRoot, 'target');
  const triple = path.basename(process.env.CARGO_BUILD_TARGET || '', '.json');
  if (triple === '..' || triple === '.') return;
  const binary = path.join(target, triple, 'release', 'codepapr.exe');
  try {
    fs.closeSync(fs.openSync(binary, 'r+'));
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw new Error(`Cannot replace ${binary} (${error.code ?? error.message}). Save your work and close this copy of CodePapr if it is running. Check file permissions or set CARGO_TARGET_DIR to another absolute path, then retry.`, { cause: error });
  }
}

const workflows = {
  'root-debug': {
    needsRust: true,
    needsDotnet: false,
    run: () => runNpm(['run', 'debug', '--workspace=@codepapr/ui'], repoRoot),
  },
  'root-release': {
    needsRust: true,
    needsDotnet: true,
    run: () => runNpm(['run', 'release:run', '--workspace=@codepapr/ui'], repoRoot),
  },
  'root-publish': {
    needsRust: true,
    needsDotnet: true,
    run: () => runNpm(['run', 'release:desktop'], repoRoot),
  },
  'root-publish-lite': {
    needsRust: true,
    needsDotnet: false,
    run: (args) => runCommand(process.execPath, [path.resolve(uiDir, 'scripts/build-lite.mjs'), ...args], { cwd: uiDir }),
  },
  'root-check-tauri': {
    needsRust: true,
    needsDotnet: false,
    run: () => runCommand('cargo', ['check', '--manifest-path', 'packages/@codepapr/ui/src-tauri/Cargo.toml', '--all'], { cwd: repoRoot }),
  },
  'ui-tauri': {
    needsRust: true,
    needsDotnet: false,
    run: (extraArgs) => runCommand(process.execPath, [path.resolve(uiDir, 'scripts/tauri-cli.mjs'), ...extraArgs], { cwd: uiDir }),
  },
  'ui-debug': {
    needsRust: true,
    needsDotnet: false,
    run: (extraArgs) => runCommand(process.execPath, [path.resolve(uiDir, 'scripts/tauri-cli.mjs'), 'dev', ...extraArgs], { cwd: uiDir }),
  },
  'ui-release-dev': {
    needsRust: true,
    needsDotnet: true,
    run: (extraArgs) => runCommand(process.execPath, [path.resolve(uiDir, 'scripts/tauri-cli.mjs'), 'dev', '--release', ...extraArgs], { cwd: uiDir }),
  },
  'ui-release-run': {
    needsRust: true,
    needsDotnet: true,
    run: (extraArgs) => runCommand(process.execPath, [path.resolve(uiDir, 'scripts/release-run.mjs'), ...extraArgs], { cwd: uiDir }),
  },
  'ui-build-tauri': {
    needsRust: true,
    needsDotnet: true,
    run: (extraArgs) => runCommand(process.execPath, [path.resolve(uiDir, 'scripts/tauri-cli.mjs'), 'build', ...extraArgs], { cwd: uiDir }),
  },
};

export async function runDesktopWorkflow(workflow, extraArgs = []) {
  if (!workflow) throw new Error('Missing desktop workflow name');
  if (!Object.hasOwn(workflows, workflow)) throw new Error(`Unknown desktop workflow: ${workflow}`);
  const selectedWorkflow = workflows[workflow];
  if (workflow === 'root-release' || workflow === 'ui-release-run') checkReleaseBinary();
  const previous = ['PATH', 'RUSTUP_TOOLCHAIN', BOOTSTRAP_ENV_KEY].map(key => [key, process.env[key]]);
  try {
    if (process.env[BOOTSTRAP_ENV_KEY] !== '1') {
      await ensureNodeDependencies();
      if (selectedWorkflow.needsRust) await ensureRustToolchain();
      if (selectedWorkflow.needsDotnet) await ensureDotnetSdk();
    }
    process.env[BOOTSTRAP_ENV_KEY] = '1';
    await selectedWorkflow.run(extraArgs);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await runDesktopWorkflow(process.argv[2], process.argv.slice(3));
  } catch (error) {
    reportError(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
