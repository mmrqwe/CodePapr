#!/usr/bin/env node

import fs from 'node:fs';
import process from 'node:process';
import { error as reportError, log, warn } from 'node:console';
import { createMacDmg } from './macos-dmg.mjs';
import { prepareHostServerBinary } from './prepare-host-server.mjs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(scriptDir, '..');
const repoRoot = path.resolve(uiDir, '../../..');
const releaseDir = path.resolve(repoRoot, 'Release');

export function sanitizeSpawnEnv(env) {
  const nextEnv = { ...env };
  delete nextEnv.VSCODE_INSPECTOR_OPTIONS;
  delete nextEnv.CODEPAPR_STAGED_HOST;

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

function option(args, name, short) {
  const index = args.findIndex(arg => arg === name || arg === short);
  if (index >= 0) return args[index + 1];
  return args.find(arg => arg.startsWith(name + '='))?.slice(name.length + 1);
}

// Native Tauri DMG scripts refuse a same-name image left by a previous build.
// Our default macOS flow creates its own isolated image and needs no cleanup.
async function withDmgBackup(args, { outputDir, triple }, build) {
  const bundles = option(args, '--bundles', '-b');
  if (process.platform !== 'darwin' || args[0] !== 'build' || args.includes('--no-bundle')
      || (bundles && !bundles.split(',').some(name => name === 'dmg' || name === 'all'))
      || option(args, '--config', '-c')) return build();

  const arch = { x86_64: 'x64', aarch64: 'aarch64', universal: 'universal' }[triple.split('-')[0]];
  if (!arch) return build();
  const config = JSON.parse(fs.readFileSync(path.join(uiDir, 'src-tauri/tauri.conf.json'), 'utf8'));
  const expected = `${config.productName}_${config.version}_${arch}.dmg`;
  const conflicts = [];
  for (const kind of ['macos', 'dmg']) {
    const dir = path.join(outputDir, 'bundle', kind);
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.replace(/^rw\.(?:\d+\.)?/i, '') !== expected) continue;
      const relative = path.relative(fs.realpathSync(repoRoot), fs.realpathSync(dir));
      const file = path.join(dir, entry.name);
      if (!entry.isFile() || path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') {
        throw new Error(`Cannot safely move ${file}. Move it aside or use a separate CARGO_TARGET_DIR.`);
      }
      conflicts.push(file);
    }
  }
  if (!conflicts.length) return build();

  const backup = fs.mkdtempSync(path.join(repoRoot, '.tmp-dmg-'));
  const moved = [];
  let replaced = false;
  try {
    for (const file of conflicts) {
      const saved = path.join(backup, String(moved.length));
      fs.renameSync(file, saved);
      moved.push({ file, saved });
    }
    const result = await build();
    replaced = fs.lstatSync(path.join(outputDir, 'bundle/dmg', expected), { throwIfNoEntry: false })?.isFile();
    return result;
  } finally {
    for (const { file, saved } of moved) {
      if (replaced) fs.unlinkSync(saved);
      else if (!fs.existsSync(file)) fs.renameSync(saved, file);
      else warn(`[tauri-cli] A new file occupies ${file}. Previous image preserved at ${saved}.`);
    }
    if (!fs.readdirSync(backup).length) fs.rmdirSync(backup);
  }
}

function collectBundleArtifacts(dir) {
  const bundled = [];
  if (!fs.existsSync(dir)) return bundled;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const file = path.join(dir, entry.name);
    const app = entry.isDirectory() && entry.name.endsWith('.app');
    if (entry.isDirectory() && !app) {
      bundled.push(...collectBundleArtifacts(file));
      continue;
    }
    // Other projects can share the Cargo target. NSIS produces *-setup.exe;
    // skip detached app executables and host binaries.
    if (!/^codepapr[_.-]/i.test(entry.name)) continue;
    if (app || /(?:\.(?:dmg|msi|appimage|deb|rpm|pkg|zip|tar\.gz)|-setup\.exe)$/i.test(entry.name)) bundled.push(file);
  }
  return bundled;
}

function artifactStamp(entry) {
  const file = entry.endsWith('.app') ? path.join(entry, 'Contents/MacOS/codepapr') : entry;
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return stat?.isFile() ? `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}` : null;
}

// Bare launchers depend on their adjacent host and resources. Only distribute
// bundles, which include those dependencies.
function releaseArtifactSnapshot(outputDir) {
  return new Map(collectBundleArtifacts(path.join(outputDir, 'bundle'))
    .map(entry => [entry, artifactStamp(entry)])
    .filter(([, stamp]) => stamp));
}

function collectReleaseArtifacts(outputDir, before, buildDmg) {
  const entries = [...releaseArtifactSnapshot(outputDir)]
    .filter(([entry, stamp]) => before.get(entry) !== stamp)
    .map(([entry]) => entry);
  if (!entries.length) throw new Error('Desktop build did not produce any new release artifacts.');
  if (buildDmg) {
    const appIndex = entries.findIndex(entry => entry.endsWith('.app'));
    if (appIndex < 0) throw new Error('Tauri did not produce a new macOS app bundle.');
    entries[appIndex] = createMacDmg(entries[appIndex], outputDir);
  }
  const current = fs.lstatSync(releaseDir, { throwIfNoEntry: false });
  if (current && (!current.isDirectory() || current.isSymbolicLink())) {
    throw new Error(`Refusing to replace unexpected release directory: ${releaseDir}`);
  }
  if (!current) fs.mkdirSync(releaseDir);
  const stage = fs.mkdtempSync(path.join(releaseDir, '.tmp-release-'));
  const changed = [];
  let preserveBackup = false;
  try {
    // Copy everything first, then swap only matching artifact names. Keep
    // earlier versions, unrelated files and builds for other platforms.
    const outputs = entries.map((entry, index) => {
      const name = path.basename(entry);
      const file = path.join(releaseDir, name);
      const next = path.join(stage, name);
      const old = fs.lstatSync(file, { throwIfNoEntry: false });
      if (old && (old.isSymbolicLink() || !artifactStamp(file))) {
        throw new Error(`Refusing to replace unexpected release artifact: ${file}`);
      }
      fs.cpSync(entry, next, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
      return { file, next, previous: old && path.join(stage, String(index)) };
    });
    for (const output of outputs) {
      const { file, next, previous } = output;
      if (previous) fs.renameSync(file, previous);
      changed.push(output);
      fs.renameSync(next, file);
    }
  } catch (error) {
    try {
      for (const { file, next, previous } of changed.reverse()) {
        if (!fs.existsSync(next)) fs.renameSync(file, next);
        if (previous) fs.renameSync(previous, file);
      }
    } catch (restoreError) {
      preserveBackup = true;
      warn(`[tauri-cli] Could not restore all artifacts. Backup at ${stage}: ${restoreError.message}`);
    }
    throw error;
  } finally {
    if (!preserveBackup) fs.rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
  }
  for (const entry of entries) log(`[tauri-cli] Staged ${path.basename(entry)} from ${entry}`);
  log(`[tauri-cli] Staged release artifacts to ${releaseDir}`);
}

function invokeTauri(args, { targetDir, stagedHost } = {}) {
  const entry = require.resolve('@tauri-apps/cli/tauri.js');
  const env = sanitizeSpawnEnv(process.env);
  // Cargo and Tauri run in different working directories. Anchor relative target directories once.
  if (targetDir) env.CARGO_TARGET_DIR = targetDir;
  if (args[0] === 'build' && stagedHost) env.CODEPAPR_STAGED_HOST = stagedHost;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], {
      cwd: uiDir, stdio: 'inherit', env,
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(Object.assign(new Error(`Tauri exited with ${signal ?? code}`), { exitCode: code ?? 1 }));
    });
  });
}

export async function runTauriCli(cliArgs, { launch = false, lite = false } = {}) {
  if (cliArgs[0] !== 'build' && cliArgs[0] !== 'dev') return invokeTauri(cliArgs);
  const debug = cliArgs[0] === 'dev' ? !cliArgs.includes('--release') : cliArgs.includes('--debug');
  const target = option(cliArgs, '--target', '-t');
  const layout = await prepareHostServerBinary({ debug, target, lite });
  if (cliArgs[0] === 'dev') return invokeTauri(cliArgs, layout);
  const { outputDir, host, triple } = layout;
  if (launch && host !== triple) {
    throw new Error(`Cannot launch a ${triple} build on ${host}. Use the desktop build workflow to package cross-target artifacts.`);
  }
  // Standard macOS packaging generates a verified image after the app-only build.
  const buildDmg = process.platform === 'darwin' && cliArgs.length === 1 && host === triple;
  const args = buildDmg ? ['build', '--bundles', 'app'] : cliArgs;
  return withDmgBackup(args, layout, async () => {
    if (launch) {
      const file = path.join(outputDir, process.platform === 'darwin'
        ? 'bundle/macos/CodePapr.app' : process.platform === 'win32' ? 'codepapr.exe' : 'codepapr');
      const before = artifactStamp(file);
      await invokeTauri(args, layout);
      const after = artifactStamp(file);
      if (!after || after === before) {
        throw new Error(`This build did not refresh ${file}. Refusing to launch an older copy.`);
      }
      return file;
    }
    const before = debug || args.includes('--no-bundle') ? null : releaseArtifactSnapshot(outputDir);
    await invokeTauri(args, layout);
    if (before) collectReleaseArtifacts(outputDir, before, buildDmg);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await runTauriCli(process.argv.slice(2));
  } catch (error) {
    reportError('[tauri-cli]', error.message);
    process.exitCode = error.exitCode ?? 1;
  }
}
