#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { log, error as reportError } from 'node:console';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(scriptDir, '..');
const repoRoot = path.resolve(uiDir, '../../..');
const srcTauriDir = path.join(uiDir, 'src-tauri');
const binariesDir = path.join(srcTauriDir, 'binaries');
const manifestPath = path.join(srcTauriDir, 'Cargo.toml');

// Tauri's beforeBuildCommand runs the UI build a second time inside the
// wrapper. Reuse only the exact file it staged, including the selected target.
function hostStamp(name) {
  if (typeof name !== 'string' || !/^codepapr-host-[a-z0-9_.-]+$/i.test(name)
      || fs.lstatSync(binariesDir).isSymbolicLink()) {
    throw new Error('Unexpected staged host server path');
  }
  const file = path.join(binariesDir, name);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new Error(`Missing staged host server: ${file}`);
  return JSON.stringify([name, stat.ino, stat.size, stat.mtimeMs]);
}

export function rustcHostTriple() {
  const output = execFileSync('rustc', ['-vV'], { encoding: 'utf8' });
  const match = output.match(/^host:\s*(.+)$/m);
  if (!match) {
    throw new Error('Could not determine rustc host triple');
  }
  return match[1].trim();
}

function cargoTargetDir() {
  const output = execFileSync(
    'cargo', ['metadata', '--format-version', '1', '--no-deps', '--manifest-path', manifestPath],
    { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  );
  const metadata = JSON.parse(output);
  if (typeof metadata.target_directory !== 'string' || !metadata.target_directory.trim()) {
    throw new Error('cargo metadata did not return target_directory');
  }
  return metadata.target_directory;
}

// Cargo emits compiler-artifact for cached binaries too. Keep progress and diagnostics
// on the terminal and stream the JSON so a clean build cannot overflow a fixed buffer.
function buildServer(debug, target, lite) {
  const args = ['build', '-p', 'codepapr-server', '--bin', 'codepapr-server', '--message-format=json-render-diagnostics'];
  if (!debug) args.push('--release');
  if (lite) args.push('--no-default-features', '--locked');
  if (target) args.push('--target', target);
  return new Promise((resolve, reject) => {
    const child = spawn('cargo', args, { cwd: repoRoot, stdio: ['inherit', 'pipe', 'inherit'] });
    const artifacts = new Set();
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        log(line);
        return;
      }
      if (message?.reason === 'compiler-artifact' && message.target?.name === 'codepapr-server'
        && message.target.kind?.includes('bin') && typeof message.executable === 'string') {
        artifacts.add(message.executable);
      }
    });
    lines.on('error', reject);
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code !== 0) reject(new Error(`Cargo server build failed (${signal ?? code}).`));
      else if (artifacts.size !== 1) reject(new Error(`Expected one codepapr-server executable, got ${artifacts.size}. Check the Cargo build target.`));
      else resolve([...artifacts][0]);
    });
  });
}

export async function prepareHostServerBinary({ debug = false, target, lite = false } = {}) {
  const profile = debug ? 'debug' : 'release';
  const host = rustcHostTriple();
  const targetDir = cargoTargetDir();
  log(`[host-server] Building codepapr-server (${profile})...`);
  const source = await buildServer(debug, target, lite);
  const outputDir = path.dirname(source);
  const parts = path.relative(targetDir, outputDir).split(path.sep);
  const triple = parts.length === 1 ? host : parts[0];
  if (!path.isAbsolute(source) || parts.length > 2 || parts.at(-1) !== profile
    || !/^[a-z0-9_][a-z0-9_.-]*$/i.test(triple) || !/^codepapr-server(?:\.exe)?$/i.test(path.basename(source))
    || !fs.lstatSync(source, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Unexpected Cargo server artifact: ${source}`);
  }

  // Tauri strips the target suffix and copies externalBin into Cargo's profile
  // directory. A separate name prevents it overwriting codepapr-server there.
  const destination = path.join(binariesDir, `codepapr-host${lite ? '-lite' : ''}-${triple}${path.extname(source)}`);
  fs.mkdirSync(binariesDir, { recursive: true });
  const current = fs.lstatSync(destination, { throwIfNoEntry: false });
  if (fs.lstatSync(binariesDir).isSymbolicLink() || (current && !current.isFile())) {
    throw new Error(`Refusing to replace an unexpected host server path: ${destination}`);
  }
  const temp = fs.mkdtempSync(path.join(binariesDir, '.tmp-server-'));
  const staged = path.join(temp, path.basename(source));
  try {
    fs.copyFileSync(source, staged);
    if (process.platform !== 'win32') fs.chmodSync(staged, 0o755);
    fs.renameSync(staged, destination);
  } finally {
    if (fs.existsSync(staged)) fs.unlinkSync(staged);
    fs.rmdirSync(temp);
  }
  log(`[host-server] Staged ${destination}`);
  return { host, triple, targetDir, outputDir, stagedHost: hostStamp(path.basename(destination)) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const prepared = process.env.CODEPAPR_STAGED_HOST;
    const lite = process.argv.includes('--lite');
    if (prepared) {
      const [name] = JSON.parse(prepared);
      if (name.startsWith('codepapr-host-lite-') !== lite) throw new Error('Mismatched staged host edition');
      if (hostStamp(name) !== prepared) throw new Error(`Staged host server changed during build: ${name}`);
      log(`[host-server] Reusing ${name} from the Tauri build.`);
    } else {
      await prepareHostServerBinary({ debug: process.argv.includes('--debug'), lite });
    }
  } catch (error) {
    reportError(error.message);
    process.exitCode = 1;
  }
}
