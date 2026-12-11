import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scripts = path.dirname(fileURLToPath(import.meta.url));
const layout = path.join(scripts, 'CodePapr.dsstore');

function mountImage(image, mount, action, readOnly = false) {
  execFileSync('hdiutil', [
    'attach', image, '-mountpoint', mount, '-noautoopen', '-nobrowse', '-quiet',
    ...(readOnly ? ['-readonly'] : []),
  ]);
  try {
    // macOS can create the event log both on mount and while Finder is open.
    const clearEvents = () => fs.rmSync(path.join(mount, '.fseventsd'), { recursive: true, force: true });
    if (!readOnly) clearEvents();
    const result = action();
    if (!readOnly) clearEvents();
    return result;
  } finally {
    try {
      execFileSync('hdiutil', ['detach', mount, '-quiet']);
    } catch {
      execFileSync('hdiutil', ['detach', mount, '-force', '-quiet']);
    }
  }
}

export function verifyInstaller(mount, appName) {
  const entries = fs.readdirSync(mount);
  const expected = ['.DS_Store', 'Applications', appName];
  if (entries.length !== expected.length || !expected.every(name => entries.includes(name))) {
    throw new Error(`Unexpected DMG contents: ${entries.join(', ')}`);
  }
  if (fs.readlinkSync(path.join(mount, 'Applications')) !== '/Applications') {
    throw new Error('Invalid Applications shortcut in DMG');
  }
  const contents = path.join(mount, appName, 'Contents');
  const iconName = execFileSync('plutil', [
    '-extract', 'CFBundleIconFile', 'raw', '-o', '-', path.join(contents, 'Info.plist'),
  ], { encoding: 'utf8' }).trim();
  const original = fs.readFileSync(path.join(scripts, '../src-tauri/icons/icon.icns'));
  const bundled = fs.readFileSync(path.join(contents, 'Resources', iconName));
  if (!original.equals(bundled)) throw new Error('DMG app icon differs from the CodePapr icon');
  console.log(`[dmg] Verified read-only installer and app icon: ${entries.join(', ')}`);
}

function arrangeInstaller(mount, appName) {
  const app = path.join(mount, appName);
  if (!fs.existsSync(path.join(app, 'Contents/Info.plist'))) {
    throw new Error(`Missing application in DMG: ${appName}`);
  }
  fs.symlinkSync('/Applications', path.join(mount, 'Applications'));
  execFileSync('SetFile', ['-a', 'E', app]);
  try {
    const metrics = execFileSync('/usr/bin/osascript', [
      path.join(scripts, 'dmg-layout.applescript'), mount, appName,
    ], { timeout: 25000, killSignal: 'SIGKILL', encoding: 'utf8' });
    console.log(`[dmg] Finder confirmed window, positions and icon size: ${metrics.trim()}`);
    return true;
  } catch (error) {
    console.warn(`[dmg] Finder unavailable, applying saved layout: ${error.message}`);
    return false;
  }
}

export function createMacDmg(app, outputDir) {
  const appName = path.basename(app);
  const product = path.basename(app, '.app');
  const version = execFileSync('plutil', [
    '-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', path.join(app, 'Contents/Info.plist'),
  ], { encoding: 'utf8' }).trim();
  const arch = { arm64: 'aarch64', x64: 'x64' }[process.arch];
  if (!arch) throw new Error(`Unsupported macOS architecture: ${process.arch}`);
  const dmgDir = path.join(outputDir, 'bundle/dmg');
  const result = path.join(dmgDir, `${product}_${version}_${arch}.dmg`);
  fs.mkdirSync(dmgDir, { recursive: true });
  const work = fs.mkdtempSync(path.join(outputDir, '.dmg-'));
  const image = path.join(work, 'installer.dmg');
  const mount = path.join(work, 'volume');
  const compressed = path.join(work, 'compressed.dmg');
  try {
    console.log(`[dmg] Creating installer for ${appName}`);
    execFileSync('hdiutil', [
      'create', '-srcfolder', app, '-volname', product, '-fs', 'HFS+',
      '-format', 'UDRW', '-quiet', image,
    ]);
    const arranged = mountImage(image, mount, () => arrangeInstaller(mount, appName));
    if (!arranged) {
      // Remount after Finder flushes any incomplete layout on eject.
      mountImage(image, mount, () => fs.copyFileSync(layout, path.join(mount, '.DS_Store')));
    }
    execFileSync('hdiutil', [
      'convert', image, '-format', 'UDZO', '-imagekey', 'zlib-level=9', '-o', compressed, '-quiet',
    ]);
    execFileSync('hdiutil', ['verify', '-quiet', compressed]);
    if (process.env.APPLE_SIGNING_IDENTITY && process.env.APPLE_SIGNING_IDENTITY !== '-') {
      execFileSync('codesign', ['--sign', process.env.APPLE_SIGNING_IDENTITY, compressed]);
    }
    mountImage(compressed, mount, () => verifyInstaller(mount, appName), true);
    fs.renameSync(compressed, result);
    return result;
  } finally {
    // Never recurse into the mounted image if detach failed.
    if (!fs.existsSync(mount)) fs.rmSync(work, { recursive: true, force: true });
  }
}
