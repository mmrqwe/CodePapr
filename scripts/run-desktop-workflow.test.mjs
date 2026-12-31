// Offline workflow fixtures. No toolchain, filesystem, process or network operations.
// node scripts/run-module-bin.mjs vitest/vitest.mjs run scripts/run-desktop-workflow.test.mjs
import path from 'node:path';
import { spawn as workflowSpawn } from 'node:child_process';
import workflowFs from 'node:fs';
import workflowProcess from 'node:process';
import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  process: { platform: 'win32', arch: 'x64', argv: [], execPath: 'fixture-node', env: {} },
  fs: {
    statSync: vi.fn(), accessSync: vi.fn(), constants: { X_OK: 1 },
    existsSync: vi.fn(), readFileSync: vi.fn(), openSync: vi.fn(), closeSync: vi.fn(),
    mkdtempSync: vi.fn(), unlinkSync: vi.fn(), rmdirSync: vi.fn(), rmSync: vi.fn(), readdirSync: vi.fn(),
  },
  spawn: vi.fn(), execFile: vi.fn(), exitCode: vi.fn(),
}));
vi.mock('node:process', () => ({ default: fixture.process }));
vi.mock('node:console', () => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: fixture.spawn, execFile: fixture.execFile }));
vi.mock('node:fs', () => ({ default: fixture.fs }));
vi.mock('node:os', () => ({ default: { homedir: () => 'fixture-home', tmpdir: () => 'fixture-temp' } }));
import { runDesktopWorkflow } from './run-desktop-workflow.mjs';

const { fs, spawn, exitCode } = fixture;
const tools = path.resolve('fixture-bin');
const stable = 'stable-x86_64-pc-windows-msvc';
const workflowCommands = () => spawn.mock.calls.map(([command, args]) => [path.basename(command), ...args]);
const rustupCalls = () => workflowCommands().filter(([name]) => name === 'rustup.exe');

beforeEach(() => {
  expect(workflowSpawn).toBe(spawn);
  expect(workflowFs).toBe(fs);
  expect(workflowProcess).toBe(fixture.process);
  vi.resetAllMocks();
  fixture.process.platform = 'win32';
  fixture.process.env = { PATH: tools, RUSTUP_HOME: 'fixture-rustup', npm_execpath: 'npm-cli.js' };
  fs.existsSync.mockImplementation(file => file.startsWith(tools) || file.endsWith('.json') || file === 'npm-cli.js');
  fs.statSync.mockImplementation(file => ({ isFile: () => fs.existsSync(file) }));
  fs.readFileSync.mockReturnValue('{"version":"1"}');
  fs.openSync.mockReturnValue(123);
  fs.mkdtempSync.mockReturnValue(path.join('fixture-temp', 'codepapr-unique'));
  fs.readdirSync.mockReturnValue(['other-user.partial']);
  fixture.execFile.mockImplementation((_command, _args, _options, done) => done(null, '8.0.408\n', ''));
  exitCode.mockReturnValue(0);
  spawn.mockImplementation((command, args, options) => {
    const child = new EventEmitter();
    const status = exitCode(path.basename(command), args, options.env);
    void Promise.resolve().then(() => child.emit('exit', status, null));
    return child;
  });
});

it.each(['EBUSY', 'EPERM', 'EACCES'])('reports only the locked release binary (%s) before bootstrapping', async code => {
  const target = path.resolve('custom target');
  fixture.process.env.CARGO_TARGET_DIR = target;
  fs.openSync.mockImplementation(() => { throw Object.assign(new Error('locked'), { code }); });
  await expect(runDesktopWorkflow('root-release')).rejects.toThrow(/close.*CARGO_TARGET_DIR/i);
  expect(fs.openSync).toHaveBeenCalledWith(path.join(target, 'release', 'codepapr.exe'), 'r+');
  expect(spawn).not.toHaveBeenCalled();
  expect(fs.rmSync).not.toHaveBeenCalled();
});

it.each([true, false])('starts release normally with an existing or absent binary (exists=%s)', async exists => {
  fixture.process.env.CODEPAPR_DESKTOP_BOOTSTRAPPED = '1';
  if (!exists) fs.openSync.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ENOENT' }); });
  await runDesktopWorkflow('ui-release-run', ['--example']);
  expect(fs.closeSync.mock.calls).toEqual(exists ? [[123]] : []);
  expect(workflowCommands()).toEqual([['fixture-node', expect.stringMatching(/release-run\.mjs$/), '--example']]);
});

it('checks the configured target triple instead of an unrelated default executable', async () => {
  fixture.process.env.CODEPAPR_DESKTOP_BOOTSTRAPPED = '1';
  fixture.process.env.CARGO_TARGET_DIR = path.resolve('alternate cargo target');
  fixture.process.env.CARGO_BUILD_TARGET = stable.slice('stable-'.length);
  await runDesktopWorkflow('ui-release-run');
  expect(fs.openSync).toHaveBeenCalledWith(
    path.join(fixture.process.env.CARGO_TARGET_DIR, fixture.process.env.CARGO_BUILD_TARGET, 'release/codepapr.exe'), 'r+');
});

it('packages Lite with Rust without looking up or installing dotnet', async () => {
  await runDesktopWorkflow('root-publish-lite');
  expect(workflowCommands()).toEqual([
    ['cargo.exe', '-V'], ['rustc.exe', '-vV'], ['fixture-node', expect.stringMatching(/build-lite\.mjs$/)],
  ]);
});

it('keeps a working Rust selection and runs editor debug without a release preflight', async () => {
  await runDesktopWorkflow('ui-debug', ['--verbose']);
  expect(fs.openSync).not.toHaveBeenCalled();
  expect(workflowCommands()).toEqual([
    ['cargo.exe', '-V'], ['rustc.exe', '-vV'], ['fixture-node', expect.stringMatching(/tauri-cli\.mjs$/), 'dev', '--verbose'],
  ]);
  expect(fs.readFileSync.mock.calls.filter(([file]) => file.endsWith('package-lock.json'))).toHaveLength(1);
});

it.each(['linux', 'darwin', 'win32'])('skips directories and unreachable commands shadowing tools on %s', async platform => {
  fixture.process.platform = platform;
  const first = path.resolve('blocked');
  const second = path.resolve('directory');
  const goodPath = platform === 'win32' ? '"' + tools + '"' : tools;
  fixture.process.env.PATH = [first, second, goodPath].join(path.delimiter);
  fs.existsSync.mockImplementation(file => file.startsWith(first) || file.startsWith(second)
    || file.startsWith(tools) || file.endsWith('.json'));
  fs.statSync.mockImplementation(file => {
    if (file.startsWith(first) && platform === 'win32') throw Object.assign(new Error('locked'), { code:'EACCES' });
    return { isFile: () => !file.startsWith(second) && fs.existsSync(file) };
  });
  fs.accessSync.mockImplementation((file, mode) => {
    expect(mode).toBe(fs.constants.X_OK);
    if (file.startsWith(first)) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
  });
  await runDesktopWorkflow('ui-debug');
  const ext = platform === 'win32' ? '.exe' : '';
  expect(spawn.mock.calls.slice(0, 2).map(([file]) => file))
    .toEqual([path.join(tools, 'cargo' + ext), path.join(tools, 'rustc' + ext)]);
  expect(fs.mkdtempSync).not.toHaveBeenCalled();
});

it('finds a working SDK later on PATH before trying to install another', async () => {
  const sdk = path.resolve('later-sdk');
  fixture.process.env.PATH = [tools, sdk].join(path.delimiter);
  fs.existsSync.mockImplementation(file => file.startsWith(tools) || file.startsWith(sdk) || file.endsWith('.json'));
  fixture.execFile.mockImplementation((file, _args, _options, done) => {
    done(null, file.startsWith(sdk) ? '10.0.100\n' : '7.0.100\n', '');
  });
  await runDesktopWorkflow('ui-build-tauri');
  expect(fixture.execFile.mock.calls.map(([file]) => file)).toEqual([
    path.join(tools, 'dotnet.exe'), path.join(sdk, 'dotnet.exe'),
  ]);
  expect(spawn.mock.calls.at(-1)[2].env.PATH.split(path.delimiter)[0]).toBe(sdk);
  expect(fs.mkdtempSync).not.toHaveBeenCalled();
});

it('reuses installed stable in the workflow only, without invoking rustup default', async () => {
  exitCode.mockImplementation((name, _args, env) => name === 'cargo.exe' && !env.RUSTUP_TOOLCHAIN ? 1 : 0);
  await runDesktopWorkflow('root-check-tauri');
  expect(rustupCalls()).toEqual([]);
  expect(spawn.mock.calls.at(-1)[2].env.RUSTUP_TOOLCHAIN).toBe(stable);
  expect(fixture.process.env.RUSTUP_TOOLCHAIN).toBeUndefined();
  expect(fixture.process.env.CODEPAPR_DESKTOP_BOOTSTRAPPED).toBeUndefined();
});

it('retries transient Rust failures without deleting toolchains, downloads or changing global defaults', async () => {
  let installs = 0;
  exitCode.mockImplementation((name, _args, env) => {
    if (name === 'rustup.exe') return ++installs < 3 ? 1 : 0;
    if (name === 'cargo.exe') return installs >= 3 && env.RUSTUP_TOOLCHAIN === stable ? 0 : 1;
    return 0;
  });
  await runDesktopWorkflow('root-check-tauri');
  expect(rustupCalls()).toEqual(Array(3).fill(['rustup.exe', 'toolchain', 'install', stable, '--profile', 'minimal']));
  expect(fs.rmSync).not.toHaveBeenCalled();
  expect(fs.readdirSync).not.toHaveBeenCalled();
});

it('preserves the original failure and stops before building when Rust cannot be installed', async () => {
  exitCode.mockReturnValue(7);
  await expect(runDesktopWorkflow('root-check-tauri')).rejects.toThrow(/exit code 7/);
  expect(rustupCalls()).toHaveLength(3);
  expect(fs.rmSync).not.toHaveBeenCalled();
  expect(fixture.process.env.RUSTUP_TOOLCHAIN).toBeUndefined();
  expect(fixture.process.env.CODEPAPR_DESKTOP_BOOTSTRAPPED).toBeUndefined();
});

it('respects an explicit broken Rust selection', async () => {
  fixture.process.env.RUSTUP_TOOLCHAIN = 'pinned-toolchain';
  exitCode.mockReturnValue(1);
  await expect(runDesktopWorkflow('ui-debug')).rejects.toThrow(/RUSTUP_TOOLCHAIN/);
  expect(rustupCalls()).toEqual([]);
  expect(fixture.process.env.RUSTUP_TOOLCHAIN).toBe('pinned-toolchain');
});

it('does not run the installer over a partial third-party Rust installation', async () => {
  fs.existsSync.mockImplementation(file => file.endsWith('cargo.exe') || file.endsWith('.json'));
  await expect(runDesktopWorkflow('ui-debug')).rejects.toThrow(/PATH and CARGO_HOME/);
  expect(fs.mkdtempSync).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
});

it('honors CARGO_HOME and returns a failed build without leaking the bootstrap flag', async () => {
  const home = path.resolve('alternate-rust');
  fixture.process.env.CARGO_HOME = home;
  fs.existsSync.mockImplementation(file => file.startsWith(home) || file.endsWith('.json'));
  exitCode.mockImplementation(name => name === 'cargo' ? 42 : 0);
  await expect(runDesktopWorkflow('root-check-tauri')).rejects.toThrow(/exit code 42/);
  expect(spawn.mock.calls[0][0]).toBe(path.join(home, 'bin', 'cargo.exe'));
  expect(spawn.mock.calls.at(-1)[2].env.PATH.split(path.delimiter)[0]).toBe(path.join(home, 'bin'));
  expect(fixture.process.env.PATH).toBe(tools);
  expect(fixture.process.env.CODEPAPR_DESKTOP_BOOTSTRAPPED).toBeUndefined();
});

it('uses an existing SDK when PATH has a runtime-only dotnet', async () => {
  const sdk = path.resolve('alternate-dotnet');
  fixture.process.env.DOTNET_ROOT = sdk;
  fs.existsSync.mockImplementation(file => file.startsWith(tools) || file.startsWith(sdk) || file.endsWith('.json'));
  fixture.execFile.mockImplementation((file, args, _options, done) => {
    expect(args).toEqual(['--version']);
    if (file.startsWith(sdk)) done(null, '10.0.100\r\n', '');
    else done(new Error('No SDK'), '', '');
  });
  await runDesktopWorkflow('ui-build-tauri');
  expect(spawn.mock.calls.at(-1)[2].env.PATH.split(path.delimiter)[0]).toBe(sdk);
  expect(fs.mkdtempSync).not.toHaveBeenCalled();
  expect(workflowCommands().at(-1)).toEqual(['fixture-node', expect.stringMatching(/tauri-cli\.mjs$/), 'build']);
});

it('isolates installer downloads and cleans up only the current partial file on failure', async () => {
  fs.existsSync.mockImplementation(file => file.startsWith('fixture-temp') || file.endsWith('.json'));
  exitCode.mockReturnValue(1);
  await expect(runDesktopWorkflow('ui-debug')).rejects.toThrow(/powershell.exe/);
  const dir = fs.mkdtempSync.mock.results[0].value;
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(spawn.mock.calls[0][1].at(-1)).toContain(path.join(dir, 'rustup-init.exe'));
  expect(fs.unlinkSync.mock.calls).toEqual([[path.join(dir, 'rustup-init.exe')]]);
  expect(fs.rmdirSync.mock.calls).toEqual([[dir]]);
  expect(fs.rmSync).not.toHaveBeenCalled();
});

it('rechecks an installed SDK and refuses to build if dotnet still reports an older SDK', async () => {
  fixture.execFile.mockImplementation((_file, _args, _options, done) => done(null, '7.0.100\n', ''));
  await expect(runDesktopWorkflow('ui-release-run')).rejects.toThrow(/SDK 8 or later/);
  expect(workflowCommands().filter(([name]) => name === 'powershell.exe')).toHaveLength(2);
  expect(workflowCommands().some(([name]) => name === 'fixture-node')).toBe(false);
  expect(fixture.execFile).toHaveBeenCalledTimes(2);
});

it('keeps a non-Windows release free of Windows lock checks and forwards root npm invocation', async () => {
  fixture.process.platform = 'darwin';
  await runDesktopWorkflow('root-release');
  expect(fs.openSync).not.toHaveBeenCalled();
  expect(workflowCommands().at(-1)).toEqual([
    'fixture-node', 'npm-cli.js', 'run', 'release:run', '--workspace=@codepapr/ui',
  ]);
  expect(spawn.mock.calls.at(-1)[2].env.CODEPAPR_DESKTOP_BOOTSTRAPPED).toBe('1');
});

it('never bootstraps an inherited object property as a workflow', async () => {
  await expect(runDesktopWorkflow('constructor')).rejects.toThrow(/Unknown desktop workflow/);
  expect(spawn).not.toHaveBeenCalled();
});
