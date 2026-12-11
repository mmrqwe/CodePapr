#!/usr/bin/env node

import fs from 'node:fs';
import { createMacDmg } from './macos-dmg.mjs';
import path from 'node:path';
import { execFileSync, execSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const tauriCliEntry = require.resolve('@tauri-apps/cli/tauri.js');
const cliArgs = process.argv.slice(2);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(scriptDir, '..');
const repoRoot = path.resolve(uiDir, '../../..');
const releaseDir = path.resolve(repoRoot, 'Release');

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

function resolveCargoTargetDir() {
  const manifestPath = path.resolve(uiDir, 'src-tauri/Cargo.toml');
  try {
    const output = execSync(
      `cargo metadata --format-version 1 --no-deps --manifest-path ${JSON.stringify(manifestPath)}`,
      {
        cwd: repoRoot,
        encoding: 'utf8',
        env: sanitizeSpawnEnv(process.env),
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    );
    const metadata = JSON.parse(output);
    if (typeof metadata.target_directory === 'string' && metadata.target_directory.trim()) {
      return path.resolve(metadata.target_directory);
    }
  } catch {
    // cargo metadata unavailable; fall through
  }

  if (process.env.CARGO_TARGET_DIR) {
    return path.resolve(process.env.CARGO_TARGET_DIR);
  }

  return path.resolve(repoRoot, 'target');
}

function candidateCargoTargetDirs() {
  const dirs = [];
  const seen = new Set();
  const add = (dirPath) => {
    if (!dirPath) {
      return;
    }
    const resolved = path.resolve(dirPath);
    if (seen.has(resolved) || !fs.existsSync(resolved)) {
      return;
    }
    seen.add(resolved);
    dirs.push(resolved);
  };

  add(resolveCargoTargetDir());
  add(process.env.CARGO_TARGET_DIR);
  add(path.resolve(repoRoot, 'target'));
  add(path.resolve(uiDir, 'src-tauri/target'));
  return dirs;
}

function cleanupStaleMacOsBundleArtifacts(args) {
  if (process.platform !== 'darwin' || args[0] !== 'build') {
    return;
  }

  const profileDir = args.includes('--debug') ? 'debug' : 'release';
  const bundleDirs = candidateCargoTargetDirs().flatMap((targetDir) => [
    path.join(targetDir, profileDir, 'bundle/macos'),
    path.join(targetDir, profileDir, 'bundle/dmg'),
  ]);
  const removablePatterns = [/\.dmg$/i, /^rw\..*\.dmg$/i];
  let removedCount = 0;

  for (const bundleDir of bundleDirs) {
    if (!fs.existsSync(bundleDir)) {
      continue;
    }

    for (const entry of fs.readdirSync(bundleDir, { withFileTypes: true })) {
      if (!entry.isFile()) {
        continue;
      }
      if (!removablePatterns.some((pattern) => pattern.test(entry.name))) {
        continue;
      }

      fs.rmSync(path.join(bundleDir, entry.name), { force: true });
      removedCount += 1;
    }
  }

  if (removedCount > 0) {
    console.log(`[tauri-cli] Removed ${removedCount} stale macOS DMG artifact(s) before build.`);
  }
}

function collectBundleArtifacts(bundleRoot, currentDir = bundleRoot) {
  if (!fs.existsSync(currentDir)) {
    return [];
  }

  const bundledArtifacts = [];
  const releaseArtifactMatchers = [
    /\.app$/i,
    /\.dmg$/i,
    /\.msi$/i,
    /\.exe$/i,
    /\.appimage$/i,
    /\.deb$/i,
    /\.rpm$/i,
    /\.pkg$/i,
    /\.zip$/i,
    /\.tar\.gz$/i,
  ];

  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const source = path.join(currentDir, entry.name);
    if (/^rw\..*\.dmg$/i.test(entry.name)) {
      continue;
    }
    if (entry.isDirectory()) {
      if (releaseArtifactMatchers.some((pattern) => pattern.test(entry.name))) {
        bundledArtifacts.push(source);
        continue;
      }
      bundledArtifacts.push(...collectBundleArtifacts(bundleRoot, source));
      continue;
    }

    if (releaseArtifactMatchers.some((pattern) => pattern.test(entry.name))) {
      bundledArtifacts.push(source);
    }
  }

  return bundledArtifacts;
}

function releaseOutputDir(args) {
  const targetIndex = args.indexOf('--target');
  const target = targetIndex >= 0
    ? args[targetIndex + 1]
    : args.find((arg) => arg.startsWith('--target='))?.slice('--target='.length)
      ?? process.env.CARGO_BUILD_TARGET;
  return path.join(resolveCargoTargetDir(), target || '', 'release');
}

function releaseArtifactSnapshot(outputDir) {
  const entries = collectBundleArtifacts(path.join(outputDir, 'bundle'));
  for (const name of ['codepapr', 'codepapr.exe']) {
    const binary = path.join(outputDir, name);
    if (fs.existsSync(binary)) entries.push(binary);
  }
  return new Map(entries.map((entry) => {
    const appBinary = path.join(entry, 'Contents', 'MacOS', 'codepapr');
    const stat = fs.statSync(entry.endsWith('.app') && fs.existsSync(appBinary) ? appBinary : entry);
    return [entry, `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`];
  }));
}

function collectReleaseArtifacts(outputDir, before, buildDmg) {
  const entries = [...releaseArtifactSnapshot(outputDir)]
    .filter(([entry, stamp]) => before.get(entry) !== stamp)
    .map(([entry]) => entry);
  if (entries.length === 0) {
    throw new Error('Desktop build did not produce any new release artifacts.');
  }
  if (buildDmg) {
    const appIndex = entries.findIndex((entry) => entry.endsWith('.app'));
    if (appIndex < 0) throw new Error('Tauri did not produce a new macOS app bundle.');
    entries[appIndex] = createMacDmg(entries[appIndex], outputDir);
  }
  const stage = fs.mkdtempSync(path.join(fs.realpathSync(repoRoot), '.tmp-release-'));
  const next = path.join(stage, 'next');
  const previous = path.join(stage, 'previous');
  fs.mkdirSync(next);
  let previousMoved = false;
  try {
    for (const entry of entries) {
      fs.cpSync(entry, path.join(next, path.basename(entry)), {
        recursive: true,
        errorOnExist: true,
        force: false,
        verbatimSymlinks: true,
      });
    }
    const current = fs.lstatSync(releaseDir, { throwIfNoEntry: false });
    if (current) {
      if (!current.isDirectory() || current.isSymbolicLink()) {
        throw new Error(`Refusing to replace unexpected release directory: ${releaseDir}`);
      }
      fs.renameSync(releaseDir, previous);
      previousMoved = true;
    }
    fs.renameSync(next, releaseDir);
    previousMoved = false;
  } finally {
    if (previousMoved) fs.renameSync(previous, releaseDir);
    fs.rmSync(stage, { recursive: true, force: true });
  }
  for (const entry of entries) {
    console.log(`[tauri-cli] Staged ${path.basename(entry)} from ${entry}`);
  }
  console.log(`[tauri-cli] Staged release artifacts to ${releaseDir}`);
}

function prepareHostServerBinary(args) {
  if (args[0] !== 'build' && args[0] !== 'dev') {
    return;
  }

  const prepareScript = path.resolve(scriptDir, 'prepare-host-server.mjs');
  const prepareArgs = [prepareScript];
  if (args[0] === 'dev' || args.includes('--debug')) {
    prepareArgs.push('--debug');
  }

  console.log('[tauri-cli] Preparing bundled codepapr-server sidecar...');
  execFileSync(process.execPath, prepareArgs, {
    cwd: uiDir,
    stdio: 'inherit',
    env: sanitizeSpawnEnv(process.env),
  });
}

cleanupStaleMacOsBundleArtifacts(cliArgs);
prepareHostServerBinary(cliArgs);

// 强制 cargo 重新编译 main.rs，确保 generate_context!() 重新嵌入最新的 dist/ 前端文件。
// 不这样做的话，如果只改了前端没改 .rs 文件，cargo 增量编译会跳过 main.rs 重编译，
// 导致二进制内嵌的是旧版前端。
function touchMainRsForFreshFrontend(args) {
  if (args[0] !== 'build') return;
  const mainRs = path.resolve(scriptDir, '../src-tauri/src/main.rs');
  if (fs.existsSync(mainRs)) {
    const now = new Date();
    fs.utimesSync(mainRs, now, now);
    console.log('[tauri-cli] Touched main.rs to ensure latest frontend is embedded.');
  }
}

touchMainRsForFreshFrontend(cliArgs);

const releaseOutput = cliArgs[0] === 'build' && !cliArgs.includes('--debug')
  ? releaseOutputDir(cliArgs)
  : null;
const releaseBefore = releaseOutput ? releaseArtifactSnapshot(releaseOutput) : null;
// The standard macOS installer uses one writable image and a bounded Finder pass.
// Keep explicit Tauri targets (including release:run's app-only build) intact.
const buildDmg = process.platform === 'darwin' && cliArgs[0] === 'build' && cliArgs.length === 1;
const args = buildDmg ? ['build', '--bundles', 'app'] : cliArgs;
const child = spawn(process.execPath, [tauriCliEntry, ...args], {
  cwd: uiDir,
  stdio: 'inherit',
  env: sanitizeSpawnEnv(process.env),
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  if (code === 0 && releaseOutput) {
    try {
      collectReleaseArtifacts(releaseOutput, releaseBefore, buildDmg);
    } catch (error) {
      console.error('[tauri-cli] Release packaging failed.', error);
      process.exitCode = 1;
      return;
    }
  }
  process.exitCode = code ?? 1;
});

child.on('error', (error) => {
  console.error(error);
  process.exit(1);
});
