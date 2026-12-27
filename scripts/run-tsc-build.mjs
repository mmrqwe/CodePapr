#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { error as reportError, warn } from 'node:console';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const packages = path.resolve(scriptDir, '../packages/@codepapr');
const runModuleBin = path.join(scriptDir, 'run-module-bin.mjs');
const cwd = fs.realpathSync(process.cwd());
const dist = path.join(cwd, 'dist');

function checkWorkspace() {
  if (path.relative(packages, path.dirname(cwd))) throw new Error(`Expected a CodePapr package directory, got ${cwd}`);
  const manifest = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
  if (manifest.name !== '@codepapr/' + path.basename(cwd) || !manifest.scripts?.build?.includes('scripts/run-tsc-build.mjs')) {
    throw new Error(`This package does not use the TypeScript build workflow: ${cwd}`);
  }
}

function existingDist() {
  const entry = fs.lstatSync(dist, { throwIfNoEntry: false });
  if (entry && (!entry.isDirectory() || entry.isSymbolicLink())) {
    throw new Error(`Refusing to replace unexpected build output: ${dist}`);
  }
  return !!entry;
}

function removeTemp(dir) {
  if (path.dirname(dir) !== cwd || !path.basename(dir).startsWith('.tmp-tsc-')) {
    throw new Error(`Unexpected temporary build directory: ${dir}`);
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    warn(`Temporary build files remain at ${dir}: ${error.message}`);
  }
}

// Windows file watchers can briefly hold a directory open after tsc exits.
// Give them 600 ms in total, without ever deleting dist to work around a lock.
async function moveOutput(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      if (attempt === 4) {
        throw new Error(`${error.code} moving ${from} to ${to}. Close watchers using dist and check directory permissions.`, { cause: error });
      }
      await delay(40 * 2 ** attempt);
    }
  }
}

async function publish(stage) {
  const backup = stage + '-previous';
  const replace = existingDist();
  if (replace) await moveOutput(dist, backup);
  try {
    await moveOutput(stage, dist);
  } catch (error) {
    if (replace) {
      try {
        await moveOutput(backup, dist);
      } catch (restoreError) {
        throw new Error(`Could not restore dist. Previous output is at ${backup}: ${restoreError.message}`, { cause: error });
      }
    }
    throw error;
  }
  if (replace) removeTemp(backup);
}

async function build(args) {
  checkWorkspace();
  existingDist();
  // Watch, incremental and alternate-project builds own their output locations and caches.
  const managed = !args.some(arg => /^(@|-[bwpi]$|--(?:build|watch|incremental|composite|tsBuildInfoFile|project|outDir|declarationDir|outFile|noEmit|emitDeclarationOnly)(?:=|$))/i.test(arg));
  // A sibling keeps source map paths (../src/...) valid after publication.
  const stage = managed ? fs.mkdtempSync(path.join(cwd, '.tmp-tsc-')) : null;
  try {
    const command = [runModuleBin, 'typescript/bin/tsc', ...args];
    if (stage) command.push('--outDir', stage);
    const child = spawnSync(process.execPath, command, { cwd, stdio: 'inherit' });
    if (child.error) throw child.error;
    if (child.status === 0 && stage && fs.readdirSync(stage).length) await publish(stage);
    return child.status ?? 1;
  } finally {
    if (stage && fs.existsSync(stage)) removeTemp(stage);
  }
}

try {
  process.exitCode = await build(process.argv.slice(2));
} catch (error) {
  reportError(error.message);
  process.exitCode = 1;
}
