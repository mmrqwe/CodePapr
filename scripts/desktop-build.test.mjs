// The real scripts run only inside temporary checkouts, with Cargo, npm, Tauri
// and application launch replaced by the local preload fixture.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';

const scripts = path.dirname(fileURLToPath(import.meta.url));
const exec = promisify(execFile);
const preload = pathToFileURL(path.join(scripts, 'fixtures/desktop-build-preload.mjs')).href;
const image = 'CodePapr_0.1.3_x64.dmg';
const installer = 'CodePapr_0.1.3_x64_zh-CN.msi';
let root, repo, ui;

function write(file, text = 'old') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
const read = file => fs.readFileSync(file, 'utf8');
const events = () => read(path.join(root, 'commands.jsonl')).trim().split('\n').map(line => JSON.parse(line));
const built = (triple = '') => path.join(repo, 'cargo output', triple, 'release');
const staged = name => path.join(ui, 'src-tauri/binaries', name);
const run = (script, scenario = {}, ...args) => {
  write(path.join(root, 'scenario.json'), JSON.stringify(scenario));
  return exec(process.execPath, ['--import', preload, path.join(ui, 'scripts', script), ...args], {
    cwd: root, timeout: 10_000,
    env: { ...process.env, NODE_OPTIONS: '', CODEPAPR_STAGED_HOST: '', CARGO_TARGET_DIR: path.join(repo, 'wrong-target'), npm_execpath: '' },
  });
};

beforeEach(() => {
  root = fs.mkdtempSync(path.resolve(scripts, '../.tmp-desktop-build-'));
  repo = path.join(root, 'checkout');
  ui = path.join(repo, 'packages/@codepapr/ui');
  const dir = path.join(ui, 'scripts');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ['tauri-cli.mjs', 'release-run.mjs', 'prepare-host-server.mjs', 'build-lite.mjs']) {
    fs.copyFileSync(path.resolve(scripts, '../packages/@codepapr/ui/scripts', name), path.join(dir, name));
  }
  write(path.join(repo, 'node_modules/@tauri-apps/cli/tauri.js'), 'throw Error("Unexpected live invocation");');
  write(path.join(dir, 'macos-dmg.mjs'), `
    import fs from 'node:fs';
    import path from 'node:path';
    export function createMacDmg(app, output) {
      if (!fs.existsSync(path.join(app, 'Contents/MacOS/codepapr'))) throw Error('Missing app');
      const dir = path.join(output, 'bundle/dmg');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, '${image}');
      fs.writeFileSync(file, 'mock installer');
      return file;
    }
  `);
  const actualUi = path.resolve(scripts, '../packages/@codepapr/ui');
  const { build, bundle } = JSON.parse(read(path.join(actualUi, 'src-tauri/tauri.conf.json')));
  write(path.join(ui, 'src-tauri/tauri.conf.json'), JSON.stringify({ productName: 'CodePapr', version: '0.1.3', build, bundle }));
  write(path.join(ui, 'src-tauri/tauri.lite.conf.json'), read(path.join(actualUi, 'src-tauri/tauri.lite.conf.json')));
  write(path.join(ui, 'package.json'), read(path.join(actualUi, 'package.json')));
  write(path.join(repo, 'target/release/codepapr.exe'));
  write(path.join(repo, 'Release/previous.exe'));
});

afterEach(() => {
  if (path.dirname(root) !== path.dirname(scripts) || !path.basename(root).startsWith('.tmp-desktop-build-')) {
    throw new Error('Unexpected fixture directory');
  }
  fs.rmSync(root, { recursive: true, force: true });
});

it.each(['', 'x86_64-pc-windows-msvc'])('launches only the Cargo-reported build (target=%s)', async triple => {
  await run('release-run.mjs', { triple });
  expect(events().map(event => event.name)).toEqual(['cargo', 'beforeBuild', 'tauri', 'launch']);
  expect(events().find(event => event.name === 'tauri').target).toBe(path.join(repo, 'cargo output'));
  expect(events().find(event => event.name === 'tauri').args).toContain('--no-bundle');
  expect(events().at(-1)).toEqual({ name: 'launch', file: path.join(built(triple), 'codepapr.exe') });
  expect(read(staged('codepapr-host-x86_64-pc-windows-msvc.exe'))).toBe('server');
  expect(read(path.join(repo, 'target/release/codepapr.exe'))).toBe('old');
  expect(fs.readdirSync(path.join(repo, 'Release'))).toEqual(['previous.exe']);
});

it('keeps the requested debug host through beforeBuildCommand', async () => {
  await run('tauri-cli.mjs', { debug: true }, 'build', '--debug');
  expect(events().map(event => event.name)).toEqual(['cargo', 'beforeBuild', 'tauri']);
  expect(read(staged('codepapr-host-x86_64-pc-windows-msvc.exe'))).toBe('debug server');
  expect(read(path.join(repo, 'Release/previous.exe'))).toBe('old');
});

it('keeps the Tauri externalBin distinct from the original Cargo server', async () => {
  await run('tauri-cli.mjs', { debug: true, signHost: true }, 'build', '--debug');
  expect(events()[0].args.slice(0, 5)).toEqual(['build', '-p', 'codepapr-server', '--bin', 'codepapr-server']);
  const output = path.join(repo, 'cargo output/debug');
  expect(read(path.join(output, 'codepapr-host.exe'))).toBe('debug server signed');
  expect(read(path.join(output, 'codepapr-server.exe'))).toBe('debug server');
  expect(read(staged('codepapr-host-x86_64-pc-windows-msvc.exe'))).toBe('debug server');
  expect(fs.existsSync(staged('codepapr-server-x86_64-pc-windows-msvc.exe'))).toBe(false);
});

it('fails if another build replaces the host before the Tauri hook', async () => {
  await expect(run('tauri-cli.mjs', { changedHost: true }, 'build')).rejects.toThrow(/Staged host server changed/);
  expect(events().map(event => event.name)).toEqual(['cargo', 'beforeBuild']);
  expect(read(path.join(repo, 'Release/previous.exe'))).toBe('old');
});

it('builds Lite without language resources and keeps the full host and installer intact', async () => {
  const triple = 'x86_64-pc-windows-msvc';
  const release = path.join(repo, 'Release');
  const fullHost = staged('codepapr-host-' + triple + '.exe');
  write(fullHost, 'full');
  write(path.join(release, installer), 'full installer');
  await run('build-lite.mjs', { lite: true, triple });
  const [cargo, , tauri] = events();
  expect(cargo.args).toContain('--no-default-features');
  expect(tauri.args).toContain('--no-default-features');
  const config = JSON.parse(read(tauri.args[tauri.args.indexOf('--config') + 1]));
  expect(config.bundle.resources).toEqual([]);
  expect(config.build.frontendDist).toBe('../dist-lite');
  expect(config.bundle.externalBin).toEqual(['binaries/codepapr-host-lite']);
  expect(JSON.parse(read(path.join(ui, 'package.json'))).scripts['build:lite']).not.toContain('sidecar');
  expect(read(staged('codepapr-host-lite-' + triple + '.exe'))).toBe('server');
  expect(read(fullHost)).toBe('full');
  expect(read(path.join(release, installer))).toBe('full installer');
  expect(read(path.join(release, 'CodePapr-Lite_0.1.3_x64-setup.exe'))).toBe('Lite installer');
});

it('publishes a fresh installer without a detached executable or deleting other releases', async () => {
  const release = path.join(repo, 'Release');
  write(path.join(release, installer));
  write(path.join(release, 'notes.txt'));
  await run('tauri-cli.mjs', {}, 'build');
  expect(events().map(event => event.name)).toEqual(['cargo', 'beforeBuild', 'tauri']);
  expect(fs.readdirSync(release).sort()).toEqual([installer, 'notes.txt', 'previous.exe']);
  expect(read(path.join(release, installer))).toBe('new installer');
  expect(read(path.join(release, 'notes.txt'))).toBe('old');
});

it('does not report a bare executable as a successful installer build', async () => {
  await expect(run('tauri-cli.mjs', { noInstaller: true }, 'build')).rejects.toThrow(/did not produce/);
  expect(fs.readdirSync(path.join(repo, 'Release'))).toEqual(['previous.exe']);
});

it('rolls back all installer swaps when one destination stays locked', async () => {
  const release = path.join(repo, 'Release');
  const other = installer.replace('zh-CN', 'en-US');
  write(path.join(release, installer));
  write(path.join(release, other));
  await expect(run('tauri-cli.mjs', { failSecondInstaller: true }, 'build')).rejects.toThrow(/installer in use/);
  expect(fs.readdirSync(release).sort()).toEqual([installer, other, 'previous.exe'].sort());
  for (const file of [installer, other]) expect(read(path.join(release, file))).toBe('old');
});

it('does not overwrite a directory bearing an installer name', async () => {
  const keep = path.join(repo, 'Release', installer, 'notes.txt');
  write(keep);
  await expect(run('tauri-cli.mjs', {}, 'build')).rejects.toThrow(/unexpected release artifact/);
  expect(read(keep)).toBe('old');
});

it('does not publish through a linked Release directory', async () => {
  const other = path.join(root, 'other-project');
  const release = path.join(repo, 'Release');
  fs.renameSync(release, other);
  fs.symlinkSync(other, release, 'junction');
  await expect(run('tauri-cli.mjs', {}, 'build')).rejects.toThrow(/unexpected release directory/);
  expect(fs.readdirSync(other)).toEqual(['previous.exe']);
});

it('stages only the default macOS installer alongside existing files', async () => {
  await run('tauri-cli.mjs', { platform: 'darwin' }, 'build');
  expect(fs.readdirSync(path.join(repo, 'Release')).sort()).toEqual([image, 'previous.exe']);
  expect(read(path.join(repo, 'Release', image))).toBe('mock installer');
});

it('leaves --no-bundle output in the Cargo directory', async () => {
  await run('tauri-cli.mjs', {}, 'build', '--no-bundle');
  expect(read(path.join(built(), 'codepapr.exe'))).toBe('new desktop app');
  expect(fs.readdirSync(path.join(repo, 'Release'))).toEqual(['previous.exe']);
});

it.each([true, false])('matches dev and release-dev host profiles (debug=%s)', async debug => {
  await run('tauri-cli.mjs', { debug }, 'dev', ...(debug ? [] : ['--release']));
  const cargo = events().find(event => event.name === 'cargo');
  expect(cargo.args.includes('--release')).toBe(!debug);
  expect(read(staged('codepapr-host-x86_64-pc-windows-msvc.exe'))).toBe(debug ? 'debug server' : 'server');
  expect(read(path.join(repo, 'Release/previous.exe'))).toBe('old');
});

it('refuses to stage through a linked host directory', async () => {
  const shared = path.join(root, 'other-project');
  const binary = 'codepapr-host-x86_64-pc-windows-msvc.exe';
  write(path.join(shared, binary));
  fs.symlinkSync(shared, path.join(ui, 'src-tauri/binaries'), 'junction');
  await expect(run('prepare-host-server.mjs')).rejects.toThrow(/Refusing to replace/);
  expect(read(path.join(shared, binary))).toBe('old');
});

it('rejects an old launcher even when an unrelated project built a new installer', async () => {
  write(path.join(built(), 'codepapr.exe'));
  await expect(run('release-run.mjs', { stale: true })).rejects.toThrow(/Refusing to launch an older copy/);
  expect(events().some(event => event.name === 'launch')).toBe(false);
  expect(read(path.join(repo, 'Release/previous.exe'))).toBe('old');
});

it('does not copy an old host when Cargo reports no matching artifact', async () => {
  await expect(run('prepare-host-server.mjs', { missingArtifact: true })).rejects.toThrow(/Expected one/);
  expect(fs.existsSync(staged('codepapr-host-x86_64-pc-windows-msvc.exe'))).toBe(false);
});

it('stages a cross-compiled server under its real target and refuses to launch it locally', async () => {
  const triple = 'aarch64-apple-darwin';
  const scenario = { triple, platform: 'darwin' };
  await run('tauri-cli.mjs', scenario, 'build', '--target', triple, '--bundles', 'app');
  expect(events()[0].args.slice(-2)).toEqual(['--target', triple]);
  expect(events().filter(event => event.name === 'cargo')).toHaveLength(1);
  expect(read(path.join(repo, 'Release/CodePapr.app/Contents/MacOS/codepapr'))).toBe('new desktop app');
  expect(read(staged('codepapr-host-' + triple))).toBe('server');
  expect(fs.existsSync(staged('codepapr-host-x86_64-apple-darwin'))).toBe(false);
  await expect(run('release-run.mjs', scenario)).rejects.toThrow(/Cannot launch/);
  expect(events().some(event => event.name === 'launch')).toBe(false);
});

it.each([0, 2])('backs up only current native DMG conflicts and restores on failure (exit=%i)', async tauriExit => {
  const current = path.join(built(), 'bundle/dmg', image);
  const partial = path.join(built(), 'bundle/macos', 'rw.123.' + image);
  const untouched = [
    path.join(built(), 'bundle/dmg/Other.dmg'), path.join(built(), 'bundle/dmg/CodePapr_0.1.2_x64.dmg'),
    path.join(built(), 'bundle/macos/rw.456.Other.dmg'), path.join(repo, 'target/release/bundle/dmg', image),
  ];
  for (const file of [...untouched, current, partial]) write(file);
  const task = run('tauri-cli.mjs', { platform: 'darwin', tauriExit }, 'build', '--bundles', 'dmg');
  if (tauriExit) await expect(task).rejects.toThrow(/Tauri exited/);
  else await task;
  expect(events().at(-1)).toMatchObject({ name: 'tauri', oldImage: false });
  for (const file of untouched) expect(read(file)).toBe('old');
  expect(read(current)).toBe(tauriExit ? 'old' : 'new dmg');
  expect(fs.existsSync(partial)).toBe(!!tauriExit);
});

it('does not clean the shared external Cargo directory', async () => {
  const current = path.join(root, 'cargo output/release/bundle/dmg', image);
  write(current);
  await expect(run('tauri-cli.mjs', { platform: 'darwin', shared: true }, 'build', '--bundles', 'dmg'))
    .rejects.toThrow(/Cannot safely move/);
  expect(read(current)).toBe('old');
  expect(events().some(event => event.name === 'tauri')).toBe(false);
});

it('keeps existing images during an app-only build and opens the new app bundle', async () => {
  const current = path.join(built(), 'bundle/dmg', image);
  write(current);
  await run('release-run.mjs', { platform: 'darwin' });
  expect(read(current)).toBe('old');
  expect(fs.readdirSync(path.join(repo, 'Release'))).toEqual(['previous.exe']);
  expect(events().at(-1)).toEqual({ name: 'launch', file: path.join(built(), 'bundle/macos/CodePapr.app') });
});
