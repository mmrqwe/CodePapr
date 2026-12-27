// Compile only disposable packages in a separate checkout layout.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';

const scripts = path.dirname(fileURLToPath(import.meta.url));
const exec = promisify(execFile);
let root;
let wrapper;
let workspace;

function makePackage(name) {
  const cwd = path.join(root, 'packages/@codepapr', name);
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'dist'));
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({
    name: '@codepapr/' + name,
    scripts: { build: 'node ../../../scripts/run-tsc-build.mjs' },
  }));
  fs.writeFileSync(path.join(cwd, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      outDir: './dist', rootDir: './src', target: 'es2020', types: [],
      skipLibCheck: true, strict: true, sourceMap: true, declaration: true,
    },
    include: ['src/**/*'],
  }));
  fs.writeFileSync(path.join(cwd, 'src/index.ts'), 'export const value = 42;');
  fs.writeFileSync(path.join(cwd, 'dist/old.js'), 'last successful build');
  return cwd;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.resolve(scripts, '../.tmp-tsc-build-test-'));
  const dir = path.join(root, 'scripts');
  fs.mkdirSync(dir);
  for (const script of ['run-module-bin.mjs', 'run-tsc-build.mjs']) {
    fs.copyFileSync(path.join(scripts, script), path.join(dir, script));
  }
  wrapper = path.join(dir, 'run-tsc-build.mjs');
  workspace = makePackage('first');
});

afterEach(() => {
  if (path.dirname(root) !== path.dirname(scripts) || !path.basename(root).startsWith('.tmp-tsc-build-test-')) {
    throw new Error('Unexpected fixture directory');
  }
  fs.rmSync(root, { recursive: true, force: true });
});

function build(cwd, ...args) {
  return exec(process.execPath, [wrapper, ...args], { cwd, timeout: 20_000 });
}

// Only intercept the wrapper's renames. The real compiler still emits a full
// package in a disposable directory, including when the output stays locked.
function buildWithLock(blocked, failures) {
  const preload = `
    import fs from 'node:fs';
    import path from 'node:path';
    const rename = fs.renameSync;
    let remaining = ${failures};
    fs.renameSync = (from, to) => {
      const operation = path.basename(from) === 'dist' ? 'save' : from.endsWith('-previous') ? 'restore' : 'publish';
      if ('${blocked}' === 'restore' && operation === 'publish') throw new Error('publish failed');
      if (operation === '${blocked}' && remaining-- > 0) {
        throw Object.assign(new Error('simulated Windows lock'), { code: 'EPERM' });
      }
      return rename(from, to);
    };
  `;
  return exec(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), wrapper],
    { cwd: workspace, timeout: 20_000 });
}

it.each(['save', 'publish'])('recovers from a transient Windows lock during %s', async operation => {
  await buildWithLock(operation, 2);
  expect(fs.readdirSync(path.join(workspace, 'dist')).sort()).toEqual(['index.d.ts', 'index.js', 'index.js.map']);
  expect(fs.readdirSync(workspace).some(name => name.startsWith('.tmp-tsc-'))).toBe(false);
}, 30_000);

it.each(['save', 'publish'])('preserves the last usable build when %s stays locked', async operation => {
  await expect(buildWithLock(operation, 1000)).rejects.toMatchObject({ stderr: expect.stringMatching(/EPERM.*dist/) });
  expect(fs.readFileSync(path.join(workspace, 'dist/old.js'), 'utf8')).toBe('last successful build');
  expect(fs.readdirSync(workspace).some(name => name.startsWith('.tmp-tsc-'))).toBe(false);
}, 30_000);

it('reports and preserves the backup if restoring dist is also blocked', async () => {
  await expect(buildWithLock('restore', 1000)).rejects.toMatchObject({
    stderr: expect.stringMatching(/Previous output is at .*\.tmp-tsc-.*-previous/),
  });
  const backups = fs.readdirSync(workspace).filter(name => name.startsWith('.tmp-tsc-'));
  expect(backups).toHaveLength(1);
  expect(fs.readFileSync(path.join(workspace, backups[0], 'old.js'), 'utf8')).toBe('last successful build');
}, 30_000);

it('publishes independent clean packages in parallel with valid source maps', async () => {
  const other = makePackage('second');
  await Promise.all([build(workspace), build(other)]);
  for (const cwd of [workspace, other]) {
    const output = path.join(cwd, 'dist');
    expect(fs.readdirSync(output).sort()).toEqual(['index.d.ts', 'index.js', 'index.js.map']);
    expect(JSON.parse(fs.readFileSync(path.join(output, 'index.js.map'), 'utf8')).sources).toEqual(['../src/index.ts']);
    expect(fs.readdirSync(cwd).some(name => name.startsWith('.tmp-tsc-'))).toBe(false);
  }
}, 30_000);

it('preserves the last good dist even when tsc emits partial output before failing', async () => {
  fs.writeFileSync(path.join(workspace, 'src/index.ts'), "export const value: number = 'bad';");
  await expect(build(workspace)).rejects.toMatchObject({ stdout: expect.stringContaining('TS2322') });
  expect(fs.readdirSync(path.join(workspace, 'dist'))).toEqual(['old.js']);
  expect(fs.readdirSync(workspace).some(name => name.startsWith('.tmp-tsc-'))).toBe(false);
}, 30_000);

it('leaves output and incremental caches in the hands of explicit compiler modes', async () => {
  await build(workspace, '--noEmit');
  expect(fs.readdirSync(path.join(workspace, 'dist'))).toEqual(['old.js']);
  await build(workspace, '--incremental', '--tsBuildInfoFile', 'cache.tsbuildinfo');
  expect(fs.existsSync(path.join(workspace, 'cache.tsbuildinfo'))).toBe(true);
  expect(fs.existsSync(path.join(workspace, 'dist/index.js'))).toBe(true);
  expect(fs.existsSync(path.join(workspace, 'dist/old.js'))).toBe(true);
}, 45_000);

it('rejects other working directories and linked outputs without touching their contents', async () => {
  const unrelated = path.join(root, 'dist');
  fs.mkdirSync(unrelated);
  fs.writeFileSync(path.join(unrelated, 'keep.txt'), 'preserve');
  await expect(build(root)).rejects.toThrow(/Expected a CodePapr package/);
  fs.renameSync(path.join(workspace, 'dist'), path.join(workspace, 'saved'));
  fs.symlinkSync(unrelated, path.join(workspace, 'dist'), 'junction');
  await expect(build(workspace)).rejects.toThrow(/Refusing to replace unexpected build output/);
  expect(fs.readFileSync(path.join(unrelated, 'keep.txt'), 'utf8')).toBe('preserve');
});
