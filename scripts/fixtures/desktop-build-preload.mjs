// Loaded only by desktop-build.test.mjs in a disposable checkout. Intercept every
// external command before the unmodified build scripts import their Node bindings.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers';

const root = process.cwd();
const checkout = path.join(root, 'checkout');
if (!path.basename(root).startsWith('.tmp-desktop-build-') || !process.argv[1].startsWith(checkout + path.sep)) {
  throw new Error('Fixture requires an isolated checkout');
}
const scenario = JSON.parse(fs.readFileSync('scenario.json', 'utf8'));
const mac = scenario.platform === 'darwin';
const host = mac ? 'x86_64-apple-darwin' : 'x86_64-pc-windows-msvc';
const target = path.join(scenario.shared ? root : checkout, 'cargo output');
const output = path.join(target, scenario.triple ?? '', scenario.debug ? 'debug' : 'release');
const ui = path.join(checkout, 'packages/@codepapr/ui');
const config = JSON.parse(fs.readFileSync(path.join(ui, 'src-tauri/tauri.conf.json'), 'utf8'));
if (scenario.lite) {
  const overrides = JSON.parse(fs.readFileSync(path.join(ui, 'src-tauri/tauri.lite.conf.json'), 'utf8'));
  Object.assign(config.build, overrides.build);
  Object.assign(config.bundle, overrides.bundle);
}
const image = path.join(output, 'bundle/dmg/CodePapr_0.1.3_x64.dmg');
const record = (event) => fs.appendFileSync('commands.jsonl', JSON.stringify(event) + '\n');
const put = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

// Tauri normally starts the UI package's npm build. Exercise its real host
// step under this same preload, without spawning npm or the native toolchain.
function beforeBuild(env) {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(ui, 'package.json'), 'utf8'));
  const task = scenario.lite ? 'build:lite' : 'build';
  if (config.build.beforeBuildCommand !== 'npm run ' + task || !scripts[task].includes('npm run build:host-server')
    || scripts['build:host-server'] !== 'node scripts/prepare-host-server.mjs') {
    throw new Error('Unexpected beforeBuildCommand; update the fixture');
  }
  record({ name: 'beforeBuild' });
  if (scenario.changedHost) {
    put(path.join(ui, 'src-tauri/binaries', 'codepapr-host-' + host + '.exe'), 'another build');
  }
  const step = path.join(ui, 'scripts/prepare-host-server.mjs');
  const flags = scripts[task].includes('build:host-server -- --lite') ? ['--lite'] : [];
  const result = childProcess.spawnSync(process.execPath, ['--import', import.meta.url, step, ...flags], {
    cwd: root, env, encoding: 'utf8', timeout: 5000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr || 'Host hook failed');
}

// Tauri copies the configured binary into the same profile directory as Cargo.
// Signing the copy must not modify the CLI's original codepapr-server.
function copyExternalBin() {
  const [binary] = config.bundle.externalBin;
  if (!/^binaries\/codepapr-(host(-lite)?|server)$/.test(binary)) throw new Error('Unexpected externalBin fixture path');
  const triple = scenario.triple || host;
  const ext = triple.includes('windows') ? '.exe' : '';
  const source = path.join(ui, 'src-tauri', binary + '-' + triple + ext);
  const destination = path.join(output, path.basename(binary) + ext);
  fs.copyFileSync(source, destination);
  if (scenario.signHost) fs.appendFileSync(destination, ' signed');
}

if (scenario.failSecondInstaller) {
  const rename = fs.renameSync;
  let count = 0;
  fs.renameSync = (from, to) => {
    if (path.dirname(to) === path.join(checkout, 'Release') && from.endsWith('.msi') && ++count === 2) {
      throw new Error('Simulated installer in use');
    }
    return rename(from, to);
  };
}

Object.defineProperty(process, 'platform', { value: scenario.platform ?? 'win32' });
childProcess.execFileSync = (command, args) => {
  if (command === 'rustc') return 'host: ' + host + '\n';
  if (command === 'cargo' && args[0] === 'metadata') return JSON.stringify({ target_directory: target });
  throw new Error('Unexpected fixture command: ' + command);
};
childProcess.spawn = (command, args, options) => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  let status = 0;
  if (command === 'cargo') {
    record({ name: 'cargo', args });
    const windows = (scenario.triple || host).includes('windows');
    const release = args.includes('--release');
    const executable = path.join(target, scenario.triple ?? '', release ? 'release' : 'debug',
      windows ? 'codepapr-server.exe' : 'codepapr-server');
    put(executable, release ? 'server' : 'debug server');
    const artifact = { reason: 'compiler-artifact', fresh: true, target: { name: 'codepapr-server', kind: ['bin'] }, executable };
    const messages = [{ ...artifact, target: { name: 'unrelated', kind: ['bin'] } }];
    if (!scenario.missingArtifact) messages.push(artifact);
    const json = messages.map(message => JSON.stringify(message)).join('\r\n') + '\r\n';
    child.stdout.write(json.slice(0, 9));
    child.stdout.end(json.slice(9));
  } else if (command === process.execPath && args[0].endsWith('tauri.js')) {
    if (args[1] === 'build') beforeBuild(options.env);
    record({ name: 'tauri', args, oldImage: fs.existsSync(image), target: options.env.CARGO_TARGET_DIR });
    status = scenario.tauriExit ?? 0;
    if (!status) copyExternalBin();
    if (!status && args[1] === 'build') {
      if (!scenario.stale) {
        const main = mac ? 'bundle/macos/CodePapr.app/Contents/MacOS/codepapr' : 'codepapr.exe';
        put(path.join(output, main), 'new desktop app');
        if (!mac && !args.includes('--no-bundle') && !scenario.noInstaller) {
          if (scenario.lite) put(path.join(output, 'bundle/nsis/CodePapr-Lite_0.1.3_x64-setup.exe'), 'Lite installer');
          else put(path.join(output, 'bundle/msi/CodePapr_0.1.3_x64_zh-CN.msi'), 'new installer');
          if (scenario.failSecondInstaller) put(path.join(output, 'bundle/msi/CodePapr_0.1.3_x64_en-US.msi'), 'new installer');
        }
      }
      if (args.includes('dmg')) put(image, 'new dmg');
      put(path.join(output, 'bundle/msi/OtherApp_1.msi'), 'unrelated concurrent build');
    }
  } else if (command === 'open' || command.endsWith('codepapr.exe')) {
    record({ name: 'launch', file: command === 'open' ? args.at(-1) : command });
  } else if (args.includes('build') && args.includes('run')) {
    record({ name: 'npm' });
  } else {
    throw new Error('Unexpected fixture command: ' + command);
  }
  setImmediate(() => {
    child.emit('exit', status, null);
    child.emit('close', status, null);
  });
  return child;
};
syncBuiltinESMExports();
