#!/usr/bin/env node
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { rustcHostTriple } from './prepare-host-server.mjs';
import { runTauriCli } from './tauri-cli.mjs';

// Keep both Cargo builds isolated from regular desktop and CLI artifacts.
const root = fileURLToPath(new URL('../../../../', import.meta.url));
const target = process.env.CARGO_BUILD_TARGET || rustcHostTriple();
const env = process.env;
env.CARGO_TARGET_DIR = path.resolve(root, env.CARGO_TARGET_DIR || 'target', 'lite');
env.CARGO_PROFILE_RELEASE_OPT_LEVEL = 's';
env.CARGO_PROFILE_RELEASE_LTO = 'thin';
env.CARGO_PROFILE_RELEASE_STRIP = 'symbols';
if (target.endsWith('-windows-msvc')) {
  // An explicit --target keeps static CRT flags off build scripts and proc macros.
  const key = `CARGO_TARGET_${target.toUpperCase().replaceAll('-', '_')}_RUSTFLAGS`;
  env[key] = [env[key], '-Ctarget-feature=+crt-static'].filter(Boolean).join(' ');
}

const config = fileURLToPath(new URL('../src-tauri/tauri.lite.conf.json', import.meta.url));
await runTauriCli([
  'build', '--config', config, '--target', target,
  '--bundles', target.includes('windows') ? 'nsis,msi' : target.includes('apple') ? 'dmg' : 'deb',
  '--', '--no-default-features', '--locked',
], { lite: true });
