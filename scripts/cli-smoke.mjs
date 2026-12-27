// Exercise the real CLI, its stdio host, and the wire fields used for human output.
// Prerequisite: cargo build -p codepapr-cli -p codepapr-server
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { smokeBinary, smokeEnv } from './smoke-env.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const cli = smokeBinary('codepapr-cli');
const root = mkdtempSync(join(tmpdir(), 'codepapr-cli-'));
const workspace = join(root, '示例 project');
const home = join(root, 'home');
const env = smokeEnv(home, {
  CODEPAPR_SERVER_BIN: smokeBinary('codepapr-server'),
});

function run(args, options = {}) {
  const result = spawnSync(cli, ['-C', workspace, ...args], {
    cwd: repo, env, encoding: 'utf8', timeout: 15_000, ...options,
  });
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  return result;
}

function success(...args) {
  const result = run(args);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function check(label, test) {
  try {
    test();
    console.log('PASS ', label);
  } catch (err) {
    console.error('FAIL ', label, err.message);
    process.exitCode = 1;
  }
}

try {
  mkdirSync(workspace);
  mkdirSync(home);
  const init = spawnSync('git', ['init', '-q'], { cwd: workspace, env, encoding: 'utf8' });
  assert.equal(init.status, 0, init.error?.message || init.stderr);
  check('doctor resolves the configured runtime outside the CodePapr source tree', () => {
    const script = join(home, 'agent-runtime.mjs');
    writeFileSync(script, '// mock sidecar');
    const result = run(['--json', 'doctor'], {
      env: { ...env, CODEPAPR_AGENT_NODE: process.execPath, CODEPAPR_AGENT_SIDECAR_SCRIPT: script },
    });
    assert.equal(result.status, 0, result.stderr);
    const { server, runtime } = JSON.parse(result.stdout);
    assert.equal(server.connected, true);
    assert.equal(runtime.nodeVersion, process.version);
    assert.equal(runtime.sidecarScript, script);
  });
  const path = join(workspace, 'a.txt');
  const data = '  hello\n  你好 needle\nlast\n';
  check('fs write preserves stdin bytes', () => {
    const result = run(['fs', 'write', 'a.txt', '-'], { input: data });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(path, 'utf8'), data);
  });
  writeFileSync(path, data);
  check('fs read reports ranges without changing content', () => {
    const result = run(['fs', 'read', 'a.txt', '--start', '2', '--end', '2']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '  你好 needle\n');
    assert.match(result.stderr, /total lines: \d+/);
  });
  check('redirected reads preserve empty files, CRLF and long text without a final newline', () => {
    for (const text of ['', '第一行\r\n第二行\r\n', '审查内容😃'.repeat(4000)]) {
      writeFileSync(join(workspace, '原文.txt'), text);
      assert.equal(success('fs', 'read', '原文.txt'), text);
    }
  });
  check('invalid piped input never runs a bare prompt', () => {
    const sidecar = join(home, 'unwanted-start.mjs');
    writeFileSync(sidecar, 'throw new Error("unexpected sidecar startup");');
    const partial = Buffer.from('断尾中文').subarray(0, -1);
    for (const args of [['chat', '解释'], ['chat'], ['run']]) {
      const failed = run(args, { input: partial, env: { ...env, CODEPAPR_AGENT_SIDECAR_SCRIPT: sidecar } });
      assert.equal(failed.status, 1);
      assert.match(failed.stderr, /stdin.*UTF-8/i);
      assert.equal(failed.stdout, '');
    }
  });
  check('fs search shows line and preview', () => {
    assert.match(success('fs', 'search', 'needle'), /a\.txt:2: 你好 needle/);
  });
  check('git status shows untracked and staged worktree changes', () => {
    assert.match(success('status'), /\?\? a\.txt/);
    success('git', 'stage', 'a.txt');
    writeFileSync(path, data + 'after staging\n');
    assert.match(success('git', 'status'), /AM a\.txt/);
  });
  success('git', 'stage', 'a.txt');
  check('commit shows the actual short id', () => {
    const output = success('git', 'commit', '-m', 'fixture');
    const head = JSON.parse(success('--json', 'status')).headShort;
    assert.ok(head && output.includes(head), output);
  });
  for (const args of [
    ['git', 'commit', '-m', 'empty'],
    ['git', 'stage', '.CodePapr/project.sqlite'],
    ['git', 'branch', '--checkout', 'missing-branch'],
  ]) {
    check(`${args[1]} errors propagate in text and JSON mode`, () => {
      const failed = run(args);
      assert.notEqual(failed.status, 0, failed.stdout);
      assert.ok(failed.stderr.trim());
      const json = run(['--json', ...args]);
      assert.notEqual(json.status, 0, json.stdout);
      assert.equal(JSON.parse(json.stdout).ok, false);
    });
  }
  check('shell returns the child exit code', () => {
    const result = run(['shell', 'node', '-e', 'process.exit(7)']);
    assert.equal(result.status, 7, result.stderr);
  });
  check('early host exit fails promptly', () => {
    // The CLI rejects --stdio and exits without replying, like a failed host startup.
    const result = run(['ping'], { env: { ...env, CODEPAPR_SERVER_BIN: cli }, timeout: 5_000 });
    assert.notEqual(result.status, 0);
  });
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
