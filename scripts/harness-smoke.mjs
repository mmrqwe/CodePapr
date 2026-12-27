#!/usr/bin/env node
/**
 * End-to-end acceptance smoke for `codepapr run` (CLI 运行时对等方案 §7).
 *
 * Spawns a scripted OpenAI-compatible mock provider, drives the real
 * codepapr-cli binary (which auto-spawns a stdio codepapr-server, which
 * launches the same Node agent sidecar the desktop uses), and asserts:
 *   1. agent mode: read executes via RUST_HOSTED_TOOLS; exit 0; events/result docs complete.
 *   2. ask mode: a hallucinated `write` never touches the filesystem; catalog omitted it.
 *   3. permissions: without --yolo a write is denied -> exit 3, file absent.
 *   4. timeout: --timeout-ms kills with exit 2 and emits run.end(timeout).
 *
 * Prereqs: cargo build -p codepapr-cli -p codepapr-server && npm run build:sidecar -w @codepapr/ui
 * Run: node scripts/harness-smoke.mjs [scenario label substring]   (from the repo root)
 */
import { spawn, spawnSync } from 'node:child_process';
import { error as reportError, log } from 'node:console';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import process from 'node:process';
import { setTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';
import listenForFetch from './smoke-http.mjs';
import { transportScenarios } from './harness-transport.mjs';
import { reopenDesktopAfterCli } from './harness-desktop-projection.mjs';
import { smokeBinary, smokeEnv } from './smoke-env.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = smokeBinary('codepapr-cli');

if (!fs.existsSync(cliPath)) {
  reportError(`missing CLI binary at ${cliPath}; run: cargo build -p codepapr-cli`);
  process.exit(1);
}

// A stale target/debug/codepapr-server silently changes behaviour (observed:
// a fixed once-grant bug re-appeared as regressions against the old binary).
// Refuse to run when Rust sources are newer than the CLI/host binaries.
const serverPath = smokeBinary('codepapr-server');
function newestSourceMtime(dir) {
  let newest = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'target' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestSourceMtime(full));
    else if (entry.name.endsWith('.rs')) newest = Math.max(newest, fs.statSync(full).mtimeMs);
  }
  return newest;
}
{
  const coreMtime = newestSourceMtime(path.join(repoRoot, 'crates', 'codepapr-core', 'src'));
  for (const [label, binPath] of [['codepapr-cli', cliPath], ['codepapr-server', serverPath]]) {
    const srcMtime = Math.max(coreMtime, newestSourceMtime(path.join(repoRoot, 'crates', label, 'src')));
    if (!fs.existsSync(binPath)) {
      reportError(`missing ${label} binary at ${binPath}; run: cargo build -p codepapr-cli -p codepapr-server`);
      process.exit(1);
    }
    if (fs.statSync(binPath).mtimeMs + 1000 < srcMtime) {
      reportError(`${label} at ${binPath} is older than sources in crates/; run: cargo build -p codepapr-cli -p codepapr-server`);
      process.exit(1);
    }
  }
}

// System temp can be a protected directory on Windows. Keep the fixture
// workspaces and their external-access test files in an isolated build directory.
const fixtureParent = path.join(repoRoot, 'target');
fs.mkdirSync(fixtureParent, { recursive: true });
const fixtureRoot = fs.mkdtempSync(path.join(fixtureParent, 'harness-smoke-'));

let failures = 0;
const check = (label, ok, detail = '') => {
  log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures += 1;
};

/** One scripted provider turn. */
function sseToolCall(name, args, callId = `call-${Math.random().toString(36).slice(2, 8)}`) {
  return JSON.stringify({
    id: 'gen-mock',
    choices: [{
      index: 0,
      delta: {
        role: 'assistant',
        tool_calls: [{
          index: 0,
          id: callId,
          function: { name, arguments: JSON.stringify(args) },
        }],
      },
      finish_reason: 'tool_calls',
    }],
  });
}

function sseContent(text, usage) {
  return JSON.stringify({
    id: 'gen-mock',
    choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }],
    usage,
  });
}

async function startMockProvider(turns, delayMs = 0, responseGate) {
  let turn = 0;
  const requests = [];
  let recordFirstRequest;
  const firstRequest = new Promise((record) => { recordFirstRequest = record; });
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', async () => {
      const request = JSON.parse(body || '{}');
      requests.push(request);
      recordFirstRequest(request);
      const requestIndex = turn;
      const script = turns[Math.min(turn, turns.length - 1)] ?? sseContent('done');
      turn += 1;
      const send = () => {
        if (typeof script !== 'string') {
          res.writeHead(script.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(script.body));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${script}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      };
      if (typeof responseGate === 'function') await responseGate(requestIndex);
      else if (responseGate) await responseGate;
      if (delayMs > 0) setTimeout(send, delayMs);
      else send();
    });
  });
  const port = await listenForFetch(server);
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    firstRequest,
    close: () => server.close(),
  };
}

function makeWorkspace(files) {
  const dir = fs.mkdtempSync(path.join(fixtureRoot, 'workspace-'));
  for (const [name, content] of Object.entries(files)) {
    const filePath = path.join(dir, name);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
  }
  return dir;
}

function runCli(workspace, extraArgs, envOverrides = {}) {
  return new Promise((resolve, reject) => {
    const fixtureHome = envOverrides.HOME ?? fs.mkdtempSync(path.join(fixtureRoot, 'home-'));
    const child = spawn(cliPath, ['-C', workspace, ...extraArgs], {
      cwd: repoRoot,
      timeout: 180_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: smokeEnv(fixtureHome, { CODEPAPR_SERVER_BIN: serverPath, ...envOverrides }),
    });
    let stdout = '';
    let stderr = '';
    child.once('error', reject);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function scenarioCompletedRun() {
  const ws = makeWorkspace({ 'a.txt': 'hello-harness' });
  const provider = await startMockProvider([
    sseToolCall('read', { relativePath: 'a.txt' }),
    sseContent('read it', {
      prompt_tokens: 180, prompt_tokens_details: { cached_tokens: 'invalid' },
      cache_read_input_tokens: 80, completion_tokens: 9,
    }),
  ]);
  const events = path.join(ws, 'run.jsonl');
  const result = path.join(ws, 'out.json');
  const { code, stderr } = await runCli(ws, [
    'run', '--mode', 'agent', '--yolo',
    '-p', 'openai', '-m', 'mock-model', '--api-key', 'k', '--base-url', provider.url,
    '--timeout-ms', '60000',
    '--events-jsonl', events, '--result-json', result,
    'read a.txt please',
  ], explicitProviderFixtureEnv());
  provider.close();
  check('completed run exits 0', code === 0, `code=${code} ${stderr.slice(0, 300)}`);
  const lines = readJsonl(events);
  const types = lines.map((l) => l.type);
  check('events: run.start/tool.start/tool.end/run.end present',
    types.includes('run.start') && types.includes('tool.start') && types.includes('tool.end') && types.includes('run.end'));
  check('events: all lines versioned v1', lines.length > 0 && lines.every((l) => l.v === 1));
  check('events: tool.start carries name+arguments',
    lines.some((l) => l.type === 'tool.start' && l.toolName === 'read' && l.arguments?.relativePath === 'a.txt'));
  check('events: tool.end carries success',
    lines.some((l) => l.type === 'tool.end' && l.toolName === 'read' && l.success === true));
  check('events: run.end reason completed',
    lines.at(-1)?.type === 'run.end' && lines.at(-1)?.exitReason === 'completed');
  if (fs.existsSync(result)) {
    const doc = JSON.parse(fs.readFileSync(result, 'utf8'));
    check('result: finalText + toolCalls + exitReason',
      doc.finalText === 'read it' && doc.toolCalls?.[0]?.name === 'read' && doc.exitReason === 'completed',
      JSON.stringify({ finalText: doc.finalText, toolCalls: doc.toolCalls, exitReason: doc.exitReason }));
    check('result: valid cache counters reach the CLI despite malformed provider metadata',
      doc.usage?.cacheReadTokens === 80 && doc.usage?.newInputTokens === 100 && doc.usage?.outputTokens === 9,
      JSON.stringify(doc.usage));
  } else {
    check('result: result-json written', false);
  }
}

async function scenarioAskCannotWrite() {
  const ws = makeWorkspace({ 'a.txt': 'x' });
  const provider = await startMockProvider([
    sseToolCall('write', { relativePath: 'evil.txt', content: 'pwned' }),
    sseContent('cannot write'),
  ]);
  const { code } = await runCli(ws, [
    'run', '--mode', 'ask', '--yolo',
    '-p', 'openai', '-m', 'mock-model', '--api-key', 'k', '--base-url', provider.url,
    '--timeout-ms', '60000',
    'try to write',
  ]);
  provider.close();
  const wrote = fs.existsSync(path.join(ws, 'evil.txt'));
  check('ask mode: write never lands on disk', !wrote);
  check('ask mode: run still completes (tool error, not crash)', code === 0, `code=${code}`);
}

async function scenarioWriteConflict() {
  const relativePath = '草稿 draft.md';
  const workspace = makeWorkspace({ [relativePath]: 'original' });
  const file = path.join(workspace, relativePath);
  const userEdit = '用户修改 🦊';
  const provider = await startMockProvider([
    sseToolCall('read', { relativePath }),
    sseToolCall('write', { relativePath, content: 'stale' }),
    sseToolCall('read', { relativePath }),
    sseToolCall('write', { relativePath, content: userEdit + ' + model' }),
    sseContent('done'),
  ], 0, index => {
    if (index === 1) fs.writeFileSync(file, userEdit);
  });
  try {
    const { code, stdout, stderr } = await runCli(workspace, [
      '--json', 'run', '--mode', 'agent', '-p', 'openai', '-m', 'mock-model',
      '--api-key', 'k', '--base-url', provider.url, '--timeout-ms', '20000', 'update the draft',
    ], explicitProviderFixtureEnv());
    const calls = JSON.parse(stdout).toolCalls;
    const lastTool = index => provider.requests[index]?.messages?.filter(row => row.role === 'tool').at(-1)?.content;
    check('write conflict: a stale rewrite fails and the next read sees the external edit',
      code === 0 && calls.length === 4 && calls[1].ok === false && lastTool(2)?.includes('FILE_WRITE_CONFLICT')
      && lastTool(3)?.includes(userEdit), stderr);
    check('write conflict: a fresh read allows the next rewrite',
      calls[3]?.ok === true && fs.readFileSync(file, 'utf8') === userEdit + ' + model');
  } finally {
    provider.close();
  }
}

async function scenarioPermissionDenied() {
  const ws = makeWorkspace({ 'a.txt': 'x' });
  // Workspace-internal writes are governed by the same path policy the
  // desktop sidecar host enforces (auto-approved); permission requests fire
  // for EXTERNAL absolute paths. Exercise the denial path with one.
  const outside = path.join(path.dirname(ws), 'evil-harness-outside.txt');
  const provider = await startMockProvider([
    sseToolCall('write', { relativePath: outside, content: 'pwned' }),
    sseContent('giving up'),
  ]);
  const result = path.join(ws, 'out.json');
  const { code } = await runCli(ws, [
    'run', '--mode', 'agent',
    '-p', 'openai', '-m', 'mock-model', '--api-key', 'k', '--base-url', provider.url,
    '--timeout-ms', '60000', '--result-json', result,
    'write without yolo',
  ]);
  provider.close();
  check('permission denied exits 3', code === 3, `code=${code}`);
  check('permission denied: file not written', !fs.existsSync(outside));
  if (fs.existsSync(result)) {
    const doc = JSON.parse(fs.readFileSync(result, 'utf8'));
    check('permission denied: exitReason=denied', doc.exitReason === 'denied', JSON.stringify(doc.exitReason));
  }
}

async function scenarioAllowlistGrant() {
  const ws = makeWorkspace({ 'a.txt': 'x' });
  const outside = path.join(path.dirname(ws), `evil-grant-${Date.now()}.txt`);
  const provider = await startMockProvider([
    sseToolCall('write', { relativePath: outside, content: 'granted' }),
    sseContent('ok'),
  ]);
  const allowlist = path.join(ws, 'allow.json');
  fs.writeFileSync(allowlist, JSON.stringify([{ tool: 'write', operation: 'write', pathGlob: '**/evil-grant-*' }]));
  const events = path.join(ws, 'run.jsonl');
  const { code } = await runCli(ws, [
    'run', '--mode', 'agent',
    '-p', 'openai', '-m', 'mock-model', '--api-key', 'k', '--base-url', provider.url,
    '--timeout-ms', '60000', '--permission', allowlist,
    '--events-jsonl', events,
    'write outside with grant',
  ]);
  provider.close();
  check('allowlist match grants external write (exit 0)', code === 0, `code=${code}`);
  // Regression: the CLI answers with scope "once"; the host must approve
  // without attempting a persisted grant (directory|file only) and the
  // write must actually land. Exit code alone used to hide the failure.
  const lines = readJsonl(events);
  const grantErrors = lines.filter((l) => l.type === 'tool.end' && l.success === false)
    .map((l) => `${l.toolName}:${l.errorPreview ?? ''}`).join(' | ');
  check('allowlist grant: file really written outside the workspace', fs.existsSync(outside), grantErrors);
  check('allowlist grant: permission approved event recorded',
    lines.some((l) => l.type === 'permission' && l.approved === true));
  check('allowlist grant: write tool.end success',
    lines.some((l) => l.type === 'tool.end' && l.toolName === 'write' && l.success === true), grantErrors);
  try { fs.unlinkSync(outside); } catch { /* ignore */ }
}

async function scenarioYoloExternalWrite() {
  const ws = makeWorkspace({ 'a.txt': 'x' });
  const outside = path.join(path.dirname(ws), `evil-yolo-${Date.now()}.txt`);
  const provider = await startMockProvider([
    sseToolCall('write', { relativePath: outside, content: 'yolo' }),
    sseContent('ok'),
  ]);
  const events = path.join(ws, 'run.jsonl');
  const { code } = await runCli(ws, [
    'run', '--mode', 'agent', '--yolo',
    '-p', 'openai', '-m', 'mock-model', '--api-key', 'k', '--base-url', provider.url,
    '--timeout-ms', '60000', '--events-jsonl', events,
    'write outside with yolo',
  ]);
  provider.close();
  check('--yolo external write exits 0', code === 0, `code=${code}`);
  const yoloLines = readJsonl(events);
  const yoloErrors = yoloLines.filter((l) => l.type === 'tool.end' && l.success === false)
    .map((l) => `${l.toolName}:${l.errorPreview ?? ''}`).join(' | ');
  check('--yolo external write: file really written', fs.existsSync(outside), yoloErrors);
  check('--yolo external write: write tool.end success',
    yoloLines.some((l) => l.type === 'tool.end' && l.toolName === 'write' && l.success === true), yoloErrors);
  try { fs.unlinkSync(outside); } catch { /* ignore */ }
}

async function scenarioSessionIdMultiTurn() {
  const ws = makeWorkspace({ 'a.txt': 'x' });
  const sessionId = `smoke-multi-${Date.now()}`;
  const p1 = await startMockProvider([sseContent('noted: purple banana')]);
  const r1 = await runCli(ws, [
    'run', '--mode', 'agent', '--yolo',
    '-p', 'openai', '-m', 'mock-model', '--api-key', 'k', '--base-url', p1.url,
    '--timeout-ms', '60000', '--session-id', sessionId,
    'remember the passphrase purple banana',
  ]);
  p1.close();
  check('multi-turn: first run exits 0', r1.code === 0, `code=${r1.code} ${r1.stderr.slice(0, 200)}`);

  const p2 = await startMockProvider([sseContent('the passphrase was purple banana')]);
  const r2 = await runCli(ws, [
    'run', '--mode', 'agent', '--yolo',
    '-p', 'openai', '-m', 'mock-model', '--api-key', 'k', '--base-url', p2.url,
    '--timeout-ms', '60000', '--session-id', sessionId,
    'what was the passphrase?',
  ]);
  // Regression: --session-id used to cold-start every invocation. The second
  // run must carry the first run's canonical history into the LLM request.
  const sentBody = p2.requests.length ? JSON.stringify(p2.requests[0]) : '';
  p2.close();
  check('multi-turn: second run exits 0', r2.code === 0, `code=${r2.code} ${r2.stderr.slice(0, 200)} address=${p2.url}`);
  check('multi-turn: second run request carries first run history',
    sentBody.includes('purple banana') && sentBody.includes('what was the passphrase?'),
    `body=${sentBody.slice(0, 160)}...`);
  check('multi-turn: second run answer reflects history',
    r2.stdout.includes('purple banana'), r2.stdout.slice(0, 120));
}

function explicitProviderFixtureEnv() {
  const home = fs.mkdtempSync(path.join(fixtureRoot, 'explicit-provider-home-'));
  // The model is configured entirely by flags. Skip vault initialization so
  // the smoke can exercise the CLI behavior without vault startup latency.
  const unusedVault = path.join(home, 'unused-vault');
  fs.writeFileSync(unusedVault, '');
  return { HOME: home, CODEPAPR_SETTINGS_VAULT_DIR: unusedVault };
}

function makeNamedSession() {
  const workspace = makeWorkspace({});
  const sessionId = 'named-session';
  const cliEnv = explicitProviderFixtureEnv();
  const run = async (provider, prompt, name) => {
    const output = path.join(workspace, `${name}.json`);
    const result = await runCli(workspace, [
      'run', '--mode', 'ask', '--tools-preset', 'minimal',
      '-p', 'openai', '-m', 'mock-model', '--api-key', 'k', '--base-url', provider.url,
      '--timeout-ms', '30000', '--session-id', sessionId, '--result-json', output,
      prompt,
    ], cliEnv);
    return { ...result, doc: fs.existsSync(output) ? JSON.parse(fs.readFileSync(output, 'utf8')) : null };
  };
  return { workspace, sessionId, run };
}

function fixtureRpc(workspace, method, params) {
  const host = spawnSync(serverPath, ['-C', workspace], {
    input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })}\n`,
    encoding: 'utf8', timeout: 15_000,
    env: smokeEnv(fixtureRoot, { CODEPAPR_SETTINGS_VAULT_DIR: path.join(fixtureRoot, 'fixture-vault') }),
  });
  if (host.error || host.status !== 0) throw new Error(`Fixture host failed: ${host.error ?? host.stderr}`);
  const reply = host.stdout.trim().split('\n').map(JSON.parse).find((message) => message.id === 1);
  if (!reply || reply.error) throw new Error(`Fixture RPC failed: ${JSON.stringify(reply)}`);
  return reply.result;
}

async function scenarioNamedSessionDesktopCheckpoint() {
  for (const surface of ['embedded checkpoint', 'active surface']) {
    const { workspace, sessionId, run } = makeNamedSession();
    const archive = [
      { id: 'old-user', role: 'user', content: 'desktop-folded-user-mark', timestamp: 1 },
      { id: 'old-assistant', role: 'assistant', content: 'desktop-folded-assistant-mark', timestamp: 2 },
    ];
    const summary = 'desktop-compacted-summary-mark';
    const checkpoint = {
      id: 'desktop-checkpoint', role: 'assistant', content: '', timestamp: 3, synthetic: true, hidden: true,
      contextCheckpoint: {
        version: 4, summary, renderedContent: summary, sourceMessageCount: 2, sourceChars: 60,
        generatedAt: 3, modelName: 'local-checkpoint', modelTier: 'local', compactionId: 'desktop-compaction',
        generation: 1, parentGeneration: 0, trigger: 'token-limit', sourceStartMessageId: 'old-user',
        sourceEndMessageId: 'old-assistant', retainedTailStartMessageId: 'tail-user', retainedMessageCount: 2,
      },
    };
    const unmounted = surface === 'active surface' ? [
      { id: 'unmounted', role: 'assistant', content: 'desktop-unmounted-mark', timestamp: 4 },
    ] : [];
    const tail = [
      { id: 'tail-user', role: 'user', content: 'desktop-retained-user-mark', timestamp: 5 },
      { id: 'tail-assistant', role: 'assistant', content: 'desktop-retained-assistant-mark', timestamp: 6 },
    ];
    const original = [...archive, checkpoint, ...unmounted, ...tail];
    const saved = fixtureRpc(workspace, 'db/saveDesktopSession', {
      sessionId, expectedRevision: null,
      sessionJson: JSON.stringify({ id: sessionId, name: 'Desktop projection fixture', provider: 'openai', model: 'mock-model', createdAt: 1 }),
      messagesJson: JSON.stringify(original),
    });
    if (surface === 'active surface') {
      fixtureRpc(workspace, 'db/commitContextCompaction', {
        requestJson: JSON.stringify({
          id: 'desktop-compaction', sessionId, expectedHistoryRevision: saved.revision,
          ...checkpoint.contextCheckpoint, sourceGeneration: 0, targetGeneration: 1, checkpointMessageId: checkpoint.id,
          summaryMode: 'local-fallback', createdAt: 3,
          nodes: [checkpoint, ...tail].map((row, position) => ({
            position, messageId: row.id, nodeKind: position === 0 ? 'checkpoint' : 'conversation',
          })),
          renderParamsJson: JSON.stringify({ pruneParams: { enabled: false }, renderVersion: 1 }),
        }),
      });
    }
    const provider = await startMockProvider([sseContent('desktop-reopen-response-mark')]);
    try {
      const resumed = await run(provider, 'desktop-reopen-user-mark', 'desktop-reopen');
      const content = provider.requests[0]?.messages?.map((message) => message.content) ?? [];
      check(`named session: ${surface} reopens with only the checkpoint and visible tail`, resumed.code === 0
        && resumed.doc?.sessionPersistence?.status === 'saved' && provider.requests.length === 1
        && content.filter((text) => text === summary).length === 1
        && tail.every((row) => content.filter((text) => text === row.content).length === 1)
        && [...archive, ...unmounted].every((row) => !content.includes(row.content)),
      `code=${resumed.code} requests=${provider.requests.length}, summary=${content.includes(summary)}, archive=${archive.filter((row) => content.includes(row.content)).length}, unmounted=${unmounted.some((row) => content.includes(row.content))}`);
      const restored = JSON.parse(fixtureRpc(workspace, 'db/loadSessionSnapshot', { sessionId }).messagesJson);
      const byId = new Map(restored.map((row) => [row.id, row]));
      check(`named session: ${surface} keeps original rows and appends the CLI turn`, original.every((row) => byId.get(row.id)?.content === row.content)
        && byId.get(checkpoint.id)?.contextCheckpoint?.renderedContent === summary
        && restored.filter((row) => row.content === 'desktop-reopen-user-mark').length === 1
        && restored.filter((row) => row.content === 'desktop-reopen-response-mark').length === 1);
    } finally {
      provider.close();
    }
    if (surface === 'active surface') {
      await reopenDesktopAfterCli({
        fixtureRoot, fixtureRpc, workspace, sessionId, run, startMockProvider, sseContent, check,
      });
    }
  }
}

async function scenarioNamedSessionCompaction() {
  const { workspace, sessionId, run } = makeNamedSession();
  const oldCallId = 'folded-read-call';
  const oldToolText = 'folded-tool-result-mark';
  const liveCallId = 'retained-read-call';
  const liveToolText = 'retained-tool-result-mark';
  const liveFile = 'retained-tool-fixture.txt';
  fs.writeFileSync(path.join(workspace, liveFile), liveToolText);
  const original = Array.from({ length: 8 }, (_, index) => {
    const number = index + 1;
    return [
      { id: `archive-user-${number}`, role: 'user', content: `question-marker-${number} ${'original question text. '.repeat(55)}`, timestamp: number * 4, projectMemoryScope: 'project' },
      ...(number === 1 ? [
        { id: 'archive-tool-call', role: 'assistant', content: '', timestamp: number * 4 + 1,
          toolCalls: [{ id: oldCallId, name: 'read', arguments: { relativePath: 'past-read.txt' } }] },
        { id: 'archive-tool-result', role: 'tool', content: oldToolText, timestamp: number * 4 + 2,
          toolResult: { toolCallId: oldCallId, success: true, result: oldToolText } },
      ] : []),
      { id: `archive-assistant-${number}`, role: 'assistant', content: `answer-marker-${number} ${'original answer text. '.repeat(55)}`, timestamp: number * 4 + 3 },
    ];
  }).flat();
  fixtureRpc(workspace, 'db/saveDesktopSession', {
    sessionId, expectedRevision: null,
    sessionJson: JSON.stringify({ id: sessionId, name: 'Compaction fixture', provider: 'openai', model: 'mock-model', createdAt: 1 }),
    messagesJson: JSON.stringify(original),
  });
  const overflow = { status: 400, body: { error: { code: 'context_length_exceeded', message: 'maximum context length exceeded' } } };
  const first = await startMockProvider([
    sseToolCall('read', { relativePath: liveFile }, liveCallId), overflow, sseContent('compacted-assistant-marker'),
  ]);
  const reopened = await startMockProvider([sseContent('reopened-assistant-marker')]);
  const messageContents = (request) => request?.messages?.map(({ content }) => content) ?? [];
  const rawOld = original[0].content;
  const hasCompactedPair = (text) => typeof text === 'string' && text.includes('question-marker-1') && text.includes('answer-marker-1');
  const hasWireToolPair = (request, callId, text) => {
    const messages = request?.messages ?? [];
    const calls = messages.flatMap((message) => message.tool_calls ?? []);
    const results = messages.filter((message) => message.role === 'tool' && message.tool_call_id === callId);
    return calls.filter((call) => call.id === callId && call.function?.name === 'read').length === 1
      && results.length === 1 && JSON.stringify(results[0].content).includes(text);
  };
  const hasSavedToolPair = (messages, callId, text) => messages.filter((row) =>
    row.toolCalls?.some((call) => call.id === callId && call.name === 'read')).length === 1
    && messages.filter((row) => row.role === 'tool' && row.toolResult?.toolCallId === callId
      && row.toolResult.success === true && row.content.includes(text)).length === 1;
  try {
    const compacted = await run(first, 'compaction-turn-user-marker', 'compacted');
    const before = messageContents(first.requests[0]);
    const after = messageContents(first.requests[2]);
    check('named session: provider overflow forces a compacted retry', compacted.code === 0
      && compacted.doc?.sessionPersistence?.status === 'saved' && first.requests.length === 3
      && before.some((content) => content === rawOld) && after.filter(hasCompactedPair).length === 1
      && !after.some((content) => content === rawOld), `code=${compacted.code} requests=${first.requests.length} ${compacted.stderr.slice(0, 220)}`);
    check('named session: compacted retry retains the live read pair and drops the folded one',
      hasWireToolPair(first.requests[1], oldCallId, oldToolText) && hasWireToolPair(first.requests[1], liveCallId, liveToolText)
      && hasWireToolPair(first.requests[2], liveCallId, liveToolText) && !JSON.stringify(first.requests[2]).includes(oldCallId));

    const saved = JSON.parse(fixtureRpc(workspace, 'db/loadSessionSnapshot', { sessionId }).messagesJson);
    const originalById = new Map(saved.map((row) => [row.id, row]));
    const retained = original.filter((row) => originalById.get(row.id)?.content === row.content
      && originalById.get(row.id)?.projectMemoryScope === row.projectMemoryScope);
    check('named session: compaction keeps every original transcript row', retained.length === original.length
      && saved.filter((row) => row.content === 'compaction-turn-user-marker').length === 1
      && saved.filter((row) => row.content === 'compacted-assistant-marker').length === 1,
    `original rows kept=${retained.length}/${original.length}, stored rows=${saved.length}`);
    check('named session: compaction persists one structured desktop-compatible checkpoint', saved.filter((row) =>
      row.synthetic === true && row.hidden === true && hasCompactedPair(row.contextCheckpoint?.renderedContent)).length === 1);
    check('named session: SQLite stores both folded and retained tool pairs with original IDs',
      hasSavedToolPair(saved, oldCallId, oldToolText) && hasSavedToolPair(saved, liveCallId, liveToolText));

    const resumed = await run(reopened, 'reopen-turn-user-marker', 'reopened');
    const restored = messageContents(reopened.requests[0]);
    check('named session: first reopened request restores the checkpoint and tail once', resumed.code === 0
      && resumed.doc?.sessionPersistence?.status === 'saved' && reopened.requests.length === 1
      && restored.filter(hasCompactedPair).length === 1
      && !restored.some((content) => content === rawOld)
      && restored.filter((content) => content === 'compacted-assistant-marker').length === 1
      && restored.filter((content) => content === 'reopen-turn-user-marker').length === 1,
    `code=${resumed.code} requests=${reopened.requests.length} checkpoints=${restored.filter(hasCompactedPair).length} ${resumed.stderr.slice(0, 180)}`);
    check('named session: reopened provider receives the retained read once and no folded tool result',
      hasWireToolPair(reopened.requests[0], liveCallId, liveToolText)
      && !JSON.stringify(reopened.requests[0] ?? {}).includes(oldCallId));

    const afterReopen = JSON.parse(fixtureRpc(workspace, 'db/loadSessionSnapshot', { sessionId }).messagesJson);
    const reopenedIds = new Set(afterReopen.map((row) => row.id));
    check('named session: reopening leaves the folded archive durable', original.every((row) => reopenedIds.has(row.id))
      && reopenedIds.size === afterReopen.length && afterReopen.some((row) => row.content === 'reopened-assistant-marker')
      && hasSavedToolPair(afterReopen, oldCallId, oldToolText) && hasSavedToolPair(afterReopen, liveCallId, liveToolText),
    `original rows kept=${original.filter((row) => reopenedIds.has(row.id)).length}/${original.length}, stored rows=${afterReopen.length}`);
  } finally {
    first.close();
    reopened.close();
  }

  // Folding the greeting alone would make the request larger. The retry
  // must use the next shrinking boundary without losing either read pair.
  const brief = makeNamedSession();
  const greeting = [
    { id: 'greeting', role: 'user', content: 'Hi', timestamp: 1 },
    { id: 'reply', role: 'assistant', content: 'Hello', timestamp: 2 },
    ...original.slice(0, 10), // Four rounds including the archived tool pair.
  ];
  fixtureRpc(brief.workspace, 'db/saveDesktopSession', {
    sessionId: brief.sessionId, expectedRevision: null,
    sessionJson: JSON.stringify({ id: brief.sessionId, name: 'Short greeting', createdAt: 1 }),
    messagesJson: JSON.stringify(greeting),
  });
  const filename = '记录 🦊.txt';
  fs.writeFileSync(path.join(brief.workspace, filename), liveToolText);
  const retry = await startMockProvider([
    sseToolCall('read', { relativePath: filename }, liveCallId), overflow, sseContent('已恢复'),
  ]);
  try {
    const result = await brief.run(retry, '读取记录', 'short-intro');
    const after = retry.requests[2];
    const saved = JSON.parse(fixtureRpc(brief.workspace, 'db/loadSessionSnapshot', { sessionId: brief.sessionId }).messagesJson);
    check('named session: short greeting does not waste the only overflow retry', result.code === 0
      && result.doc?.sessionPersistence?.status === 'saved' && retry.requests.length === 3
      && messageContents(after).some(text => hasCompactedPair(text) && text.includes('Hi'))
      && hasWireToolPair(after, liveCallId, liveToolText) && !JSON.stringify(after).includes(oldCallId)
      && hasSavedToolPair(saved, oldCallId, oldToolText) && hasSavedToolPair(saved, liveCallId, liveToolText),
    'exit=' + result.code + ' requests=' + retry.requests.length);
  } finally {
    retry.close();
  }
}

async function scenarioConcurrentNamedSession() {
  const { run } = makeNamedSession();
  const baseline = 'baseline-assistant-marker';
  const winner = 'winning-assistant-marker';
  const loser = 'stale-assistant-marker';
  const original = await startMockProvider([sseContent(baseline), sseContent('history inspected')]);
  let releaseWinner;
  let releaseLoser;
  const first = await startMockProvider([sseContent(winner)], 0, new Promise((release) => { releaseWinner = release; }));
  const second = await startMockProvider([sseContent(loser)], 0, new Promise((release) => { releaseLoser = release; }));
  try {
    const seed = await run(original, 'baseline-user-marker', 'seed');
    check('named session: seed saved', seed.code === 0 && seed.doc?.sessionPersistence?.status === 'saved', seed.stderr);

    const firstRun = run(first, 'winning-user-marker', 'winner');
    const secondRun = run(second, 'stale-user-marker', 'loser');
    // Both processes must have restored before the first one can commit.
    const overlap = await Promise.race([
      Promise.all([first.firstRequest, second.firstRequest]),
      firstRun.then(() => null),
      secondRun.then(() => null),
    ]);
    const baselineHistory = (request) => request?.messages?.filter(({ content }) =>
      typeof content === 'string' && (content.includes('baseline-user-marker') || content.includes(baseline)));
    const firstHistory = baselineHistory(overlap?.[0]);
    const secondHistory = baselineHistory(overlap?.[1]);
    check('named session: both processes restored the same two baseline messages before either committed',
      firstHistory?.length === 2 && JSON.stringify(firstHistory) === JSON.stringify(secondHistory),
      `baseline messages=${firstHistory?.length ?? 0}/${secondHistory?.length ?? 0}`);

    releaseWinner();
    const committed = await firstRun;
    releaseLoser();
    const stale = await secondRun;
    check('named session: first commit saved', committed.code === 0 && committed.doc?.exitReason === 'completed'
      && committed.doc?.sessionPersistence?.status === 'saved', committed.stderr);
    check('named session: stale commit failed and preserved its generated output', stale.code === 1
      && stale.doc?.exitReason === 'session-history-conflict' && stale.doc?.sessionPersistence?.status === 'conflict'
      && stale.doc?.finalText?.includes(loser), `code=${stale.code} ${stale.stderr}`);

    const witness = await run(original, 'inspect stored history', 'witness');
    const stored = JSON.stringify(original.requests.at(-1)?.messages ?? []);
    check('named session: a new process restores the winner and no stale turn', witness.code === 0
      && original.requests.length === 2 && stored.includes('baseline-user-marker') && stored.includes(baseline)
      && stored.includes('winning-user-marker') && stored.includes(winner)
      && !stored.includes('stale-user-marker') && !stored.includes(loser), witness.stderr);
  } finally {
    releaseWinner();
    releaseLoser();
    for (const provider of [original, first, second]) provider.close();
  }
}

async function scenarioUnreadableNamedSession() {
  const { workspace, run } = makeNamedSession();
  const provider = await startMockProvider([sseContent('history seed')]);
  try {
    const seed = await run(provider, 'seed a valid session before simulating an unreadable database', 'seed');
    check('unreadable history: seed saved', seed.code === 0 && seed.doc?.sessionPersistence?.status === 'saved', seed.stderr);
    const dbPath = path.join(workspace, '.CodePapr', 'project.sqlite');
    fs.writeFileSync(dbPath, 'invalid SQLite contents', { flag: 'r+' });

    const runAfterFailure = await run(provider, 'this must never reach the model', 'restore-failed');
    check('unreadable history: restore failed before making a model request', runAfterFailure.code === 1
      && runAfterFailure.doc?.exitReason === 'session-history-restore-failed'
      && runAfterFailure.doc?.sessionPersistence?.status === 'restore-failed' && provider.requests.length === 1,
    `code=${runAfterFailure.code} requests=${provider.requests.length} ${runAfterFailure.stderr}`);
  } finally {
    provider.close();
  }
}

async function scenarioProvider4xx() {
  const ws = makeWorkspace({ 'a.txt': 'x' });
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests += 1;
    req.resume();
    req.on('end', () => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'bad model' } }));
    });
  });
  const port = await listenForFetch(server);
  const url = `http://127.0.0.1:${port}/v1`;
  const result = path.join(ws, 'out.json');
  const { code } = await runCli(ws, [
    'run', '--mode', 'agent', '--yolo',
    '-p', 'openai', '-m', 'mock-model', '--api-key', 'k', '--base-url', url,
    '--timeout-ms', '20000', '--result-json', result,
    'this should fail',
  ]);
  server.close();
  check('provider 4xx exits non-zero', code !== 0, `code=${code} requests=${requests}`);
  check('provider 4xx does not hang (retriable=false short-circuits)', requests >= 1 && requests <= 6, `requests=${requests}`);
  if (fs.existsSync(result)) {
    const doc = JSON.parse(fs.readFileSync(result, 'utf8'));
    check('provider 4xx: exitReason=error', doc.exitReason === 'error', JSON.stringify(doc.exitReason));
  }
}

async function scenarioTimeout() {
  const ws = makeWorkspace({ 'a.txt': 'x' });
  const provider = await startMockProvider([sseContent('slow')], 8000);
  const events = path.join(ws, 'run.jsonl');
  const { code } = await runCli(ws, [
    'run', '--mode', 'agent', '--yolo',
    '-p', 'openai', '-m', 'mock-model', '--api-key', 'k', '--base-url', provider.url,
    '--timeout-ms', '1500', '--events-jsonl', events,
    'be slow',
  ]);
  provider.close();
  check('timeout exits 2', code === 2, `code=${code}`);
  const lines = readJsonl(events);
  check('timeout: run.end(timeout) recorded',
    lines.some((l) => l.type === 'run.end' && l.exitReason === 'timeout'));
}

async function scenarioTimeoutDuringTool() {
  const ws = makeWorkspace({ 'slow.cjs': 'setTimeout(() => {}, 8000);\n' });
  // A timer starts executing, then the deadline hits mid-tool. The v1
  // protocol promises every started tool still gets an end/cancel line.
  const provider = await startMockProvider([
    sseToolCall('bash', { action: 'run', command: 'node slow.cjs' }),
    sseContent('never reached'),
  ]);
  const events = path.join(ws, 'run.jsonl');
  const { code } = await runCli(ws, [
    'run', '--mode', 'agent', '--yolo',
    '-p', 'openai', '-m', 'mock-model', '--api-key', 'k', '--base-url', provider.url,
    '--timeout-ms', '2500', '--events-jsonl', events,
    'sleep then time out',
  ]);
  provider.close();
  check('timeout mid-tool exits 2', code === 2, `code=${code}`);
  const lines = readJsonl(events);
  const starts = lines.filter((l) => l.type === 'tool.start').map((l) => l.toolCallId);
  const ends = new Set(lines.filter((l) => l.type === 'tool.end').map((l) => l.toolCallId));
  check('timeout mid-tool: a tool actually started', starts.length === 1, JSON.stringify(starts));
  check('timeout mid-tool: every tool.start has a tool.end/cancel line',
    starts.every((id) => ends.has(id)),
    JSON.stringify({ starts, ends: [...ends] }));
  check('timeout mid-tool: tool.start lines are unique per toolCallId',
    new Set(starts).size === starts.length);
}

async function scenarioQuotedShellCommand() {
  const ws = makeWorkspace({});
  const provider = await startMockProvider([
    sseToolCall('bash', { action: 'run', command: `node -e "console.log('quoted value')" && echo chain finished` }),
    sseContent('done'),
  ]);
  const events = path.join(ws, 'run.jsonl');
  const shell = await runCli(ws, [
    'run', '-p', 'openai', '-m', 'mock-model', '--api-key', 'k', '--base-url', provider.url,
    '--timeout-ms', '10000', '--events-jsonl', events, 'run the command',
  ]);
  provider.close();
  const toolEnd = readJsonl(events).find((line) => line.type === 'tool.end' && line.toolName === 'bash');
  const result = toolEnd?.outputPreview ? JSON.parse(toolEnd.outputPreview) : undefined;
  check('shell preserves quoted arguments and command chaining',
    shell.code === 0 && result?.status === 0 && result.stdout.trim().split(/\r?\n/).join('\n') === 'quoted value\nchain finished',
    String(result?.stderr ?? shell.stderr).slice(0, 200));

  const node = process.platform === 'win32' ? 'node.exe' : 'node';
  const direct = await runCli(ws, ['shell', node, '-e', "console.log('direct value')"]);
  check('direct executable launch preserves argument boundaries',
    direct.code === 0 && direct.stdout.trim() === 'direct value', direct.stderr.slice(0, 200));
}

async function scenarioToolsPresetMinimal() {
  const ws = makeWorkspace({ 'a.txt': 'x' });
  const provider = await startMockProvider([sseContent('done')]);
  const events = path.join(ws, 'run.jsonl');
  const { code } = await runCli(ws, [
    'run', '--mode', 'agent', '--yolo', '--tools-preset', 'minimal',
    '-p', 'openai', '-m', 'mock-model', '--api-key', 'k', '--base-url', provider.url,
    '--timeout-ms', '60000', '--events-jsonl', events,
    'noop',
  ]);
  provider.close();
  check('minimal preset: run exits 0', code === 0, `code=${code}`);
  const lines = readJsonl(events);
  const runStart = lines.find((l) => l.type === 'run.start');
  const tools = (runStart?.tools ?? []).slice().sort();
  const expected = ['bash', 'edit', 'grep', 'read', 'webfetch', 'websearch', 'write'];
  check('minimal preset: exactly the 7 allowlist tools (no git/lsp/todo/memory/app)',
    JSON.stringify(tools) === JSON.stringify(expected), JSON.stringify(tools));
}

async function scenarioToolsPresetMinimalRejectsNonAllowlist() {
  const ws = makeWorkspace({ 'a.txt': 'x' });
  // Hallucinate `git` (a Rust-hosted tool that exists on the default surface):
  // under minimal the worker never registered it -> must fail as unknown tool,
  // and the run must still complete (tool error, not crash).
  const provider = await startMockProvider([
    sseToolCall('git', { action: 'status' }),
    sseToolCall('read', { relativePath: 'a.txt' }),
    sseContent('recovered'),
  ]);
  const events = path.join(ws, 'run.jsonl');
  const result = path.join(ws, 'out.json');
  const { code } = await runCli(ws, [
    'run', '--mode', 'agent', '--yolo', '--tools-preset', 'minimal',
    '-p', 'openai', '-m', 'mock-model', '--api-key', 'k', '--base-url', provider.url,
    '--timeout-ms', '60000', '--events-jsonl', events, '--result-json', result,
    'git status then read',
  ]);
  provider.close();
  check('minimal + hallucinated git: run completes (exit 0)', code === 0, `code=${code}`);
  const lines = readJsonl(events);
  const gitEnd = lines.find((l) => l.type === 'tool.end' && l.toolName === 'git');
  check('minimal: git call rejected as unknown tool', gitEnd?.success === false, JSON.stringify(gitEnd));
  check('minimal: allowlisted read still works',
    lines.some((l) => l.type === 'tool.end' && l.toolName === 'read' && l.success === true));
}

async function scenarioToolsPresetDefaultSurface() {
  const ws = makeWorkspace({ 'a.txt': 'x' });
  const provider = await startMockProvider([sseContent('done')]);
  const events = path.join(ws, 'run.jsonl');
  await runCli(ws, [
    'run', '--mode', 'agent', '--yolo',
    '-p', 'openai', '-m', 'mock-model', '--api-key', 'k', '--base-url', provider.url,
    '--timeout-ms', '60000', '--events-jsonl', events,
    'noop',
  ]);
  provider.close();
  const lines = readJsonl(events);
  const tools = lines.find((l) => l.type === 'run.start')?.tools ?? [];
  check('default preset: full surface incl. git/lsp/todo (>7)',
    tools.includes('git') && tools.includes('lsp') && tools.includes('todo') && tools.length > 7,
    `count=${tools.length}`);
}

async function scenarioMinimalPromptHygiene() {
  const ws = makeWorkspace({ 'a.txt': 'x' });
  const provider = await startMockProvider([sseContent('done')]);
  await runCli(ws, [
    'run', '--mode', 'agent', '--yolo', '--tools-preset', 'minimal',
    '-p', 'openai', '-m', 'mock-model', '--api-key', 'k', '--base-url', provider.url,
    '--timeout-ms', '60000',
    'noop',
  ]);
  const body = JSON.stringify(provider.requests[0] ?? {});
  provider.close();
  const stale = ['`todo`', '`diagnostics(', '`question`', 'read/graph/lsp', '[git]', '[lsp]', '[graph]', '[todo]', '[task]', '[question]', '[diagnostics]', 'TodoList'];
  const leaks = stale.filter((token) => body.includes(token));
  check('minimal: prompt mentions no removed tools', leaks.length === 0, `leaks=${JSON.stringify(leaks)}`);
  check('minimal: prompt keeps allowed tool guidance', body.includes('[bash]') && body.includes('你处于 Agent 模式'));
  check('minimal: request schema has exactly 7 tools', Array.isArray(provider.requests[0]?.tools) && provider.requests[0].tools.length === 7,
    `tools=${provider.requests[0]?.tools?.map((t) => t.function?.name ?? t.name)?.join(',')}`);
}

async function scenarioDefaultPrompt(mode) {
  const ws = makeWorkspace({ 'a.txt': 'x' });
  const provider = await startMockProvider([sseContent('done')]);
  await runCli(ws, [
    'run', '--mode', mode, '--yolo',
    '-p', 'openai', '-m', 'mock-model', '--api-key', 'k', '--base-url', provider.url,
    '--timeout-ms', '60000',
    'noop',
  ]);
  const request = provider.requests[0];
  const prompt = request?.messages
    ?.filter(message => ['system', 'developer'].includes(message.role))
    .map(message => message.content).join('\n') ?? '';
  provider.close();
  const tools = new Set(request?.tools?.map(tool => tool.function?.name ?? tool.name));
  const missing = ['git', 'todo', 'lsp', 'bash', 'diagnostics'].filter(name =>
    !tools.has(name) || !prompt.includes(`[${name}]`));
  check(`${mode}: system prompt guides the tools actually offered to the model`,
    missing.length === 0, `missing=${JSON.stringify(missing)}`);
  check(`${mode}: question and its guidance appear only in plan mode`,
    tools.has('question') === (mode === 'plan') && prompt.includes('[question]') === (mode === 'plan'));
  // CLI sessions without agent definitions cannot delegate work.
  check(`${mode}: optional graph and delegation guidance match the available tools`,
    ['task', 'graph'].every(name => prompt.includes(`[${name}]`) === tools.has(name))
      && prompt.includes('Explore') === tools.has('task'));
}

async function scenarioSidecarExit() {
  const ws = makeWorkspace({
    'exit-sidecar.mjs': `
import { createInterface } from 'node:readline';
const input = createInterface({ input: process.stdin });
for await (const line of input) {
  const frame = JSON.parse(line);
  if (frame.type === 'harness/ping') console.log(JSON.stringify({ type: 'harness-pong' }));
  if (frame.type === 'harness/init') console.log(JSON.stringify({ type: 'harness-ready', toolNames: [] }));
  if (frame.type === 'harness/run') process.exit(7);
}
`,
  });
  const events = path.join(ws, 'run.jsonl');
  const { code, stderr } = await runCli(ws, [
    'run', '--yolo', '-p', 'openai', '-m', 'mock-model', '--api-key', 'k',
    '--base-url', 'http://127.0.0.1:1/v1', '--timeout-ms', '5000', '--events-jsonl', events,
    'noop',
  ], { CODEPAPR_AGENT_SIDECAR_SCRIPT: path.join(ws, 'exit-sidecar.mjs') });
  const lines = readJsonl(events);
  check('unexpected sidecar exit returns runtime error', code === 1, `code=${code} ${stderr.slice(0, 200)}`);
  check('unexpected sidecar exit records details',
    lines.some((line) => line.type === 'error' && line.error?.includes('exit 7')));
  check('unexpected sidecar exit records run.end(error)',
    lines.some((line) => line.type === 'run.end' && line.exitReason === 'error'));
}

async function scenarioProjectMemory() {
  const memory = '# Local project memory\n- project-memory-marker';
  const ws = makeWorkspace({ '.CodePapr/MEMORY.md': memory });
  const memoryPath = path.join(ws, '.CodePapr', 'MEMORY.md');
  const provider = await startMockProvider([sseContent('done')]);
  const cliEnv = explicitProviderFixtureEnv();
  const args = [
    '-p', 'openai', '-m', 'mock-model', '--api-key', 'k', '--base-url', provider.url,
    '--timeout-ms', '10000', 'noop',
  ];
  const regular = await runCli(ws, ['run', '--tools-preset', 'default', ...args], cliEnv);
  const minimal = await runCli(ws, ['run', '--tools-preset', 'minimal', ...args], cliEnv);
  fs.writeFileSync(memoryPath, `${memory}\n${'x'.repeat(64_000)}`);
  const oversized = await runCli(ws, ['run', '--tools-preset', 'default', ...args], cliEnv);
  fs.unlinkSync(memoryPath);
  const absent = await runCli(ws, ['run', '--tools-preset', 'default', ...args], cliEnv);
  fs.mkdirSync(memoryPath);
  const malformed = await runCli(ws, ['run', '--tools-preset', 'default', ...args], cliEnv);
  provider.close();

  check('project memory is included in default bootstrap',
    regular.code === 0 && JSON.stringify(provider.requests[0] ?? {}).includes(JSON.stringify(memory).slice(1, -1)),
    `code=${regular.code}`);
  check('minimal bootstrap omits project memory',
    minimal.code === 0 && provider.requests[1] && !JSON.stringify(provider.requests[1]).includes('project-memory-marker'),
    `code=${minimal.code}`);
  const warned = ({ stderr }) => stderr.includes('project memory could not be read');
  check('oversized project memory is omitted as a whole',
    oversized.code === 0 && warned(oversized) && provider.requests[2] && !JSON.stringify(provider.requests[2]).includes('project-memory-marker'),
    `code=${oversized.code}`);
  check('confirmed missing project memory starts without a warning',
    absent.code === 0 && !warned(absent) && provider.requests[3] && !JSON.stringify(provider.requests[3]).includes('project-memory-marker'),
    `code=${absent.code}`);
  check('invalid memory file warns and the request still runs',
    malformed.code === 0 && warned(malformed) && provider.requests[4] && !JSON.stringify(provider.requests[4]).includes('project-memory-marker'),
    `code=${malformed.code}`);
}

async function scenarioDurableMemory() {
  const marker = 'fixture-priority-saffron';
  const memoryRequest = `請記住我偏好的專案標記是 ${marker}。`;
  const oldMemory = '# Project memory\n- Preserve the existing fixture fact.\n';
  const newMemory = `${oldMemory}- Preferred marker is ${marker}.\n`;
  const ws = makeWorkspace({ '.CodePapr/MEMORY.md': oldMemory });
  const memoryPath = path.join(ws, '.CodePapr', 'MEMORY.md');
  const events = path.join(ws, 'memory.ndjson');
  const cliEnv = explicitProviderFixtureEnv();
  const provider = await startMockProvider([
    sseContent('I have noted the preference.'),
    sseContent(newMemory),
    sseContent('Fresh process completed.'),
  ]);
  try {
    const args = [
      '-p', 'openai', '-m', 'mock-model', '--api-key', 'k', '--base-url', provider.url,
      '--timeout-ms', '30000', '--tools-preset', 'default',
    ];
    const first = await runCli(ws, [
      'run', ...args, '--events-jsonl', events,
      `${'Background information for this project. '.repeat(40)}\n${memoryRequest}`,
    ], cliEnv);
    check('CLI persists validated memory before exiting', first.code === 0
      && fs.readFileSync(memoryPath, 'utf8') === newMemory
      && readJsonl(events).some((event) => event.type === 'memory.maintenance' && event.outcome === 'updated'),
    `code=${first.code} ${first.stderr.slice(0, 200)}`);
    check('CLI passes the complete Traditional Chinese memory request to the zero-tool curator', provider.requests.length === 2
      && !(provider.requests[1].tools?.length > 0)
      && JSON.stringify(provider.requests[1]).includes('<current_memory>')
      && JSON.stringify(provider.requests[1]).includes(memoryRequest));
    const restarted = await runCli(ws, ['run', ...args, '--mode', 'ask', 'Which marker is preferred?'], cliEnv);
    check('fresh CLI and sidecar load the durable note', restarted.code === 0
      && provider.requests.length === 3
      && JSON.stringify(provider.requests[2]).includes(marker),
    `code=${restarted.code}`);
  } finally {
    provider.close();
  }
}

async function scenarioMemoryConflictRetry() {
  const pathInProject = '.CodePapr/MEMORY.md';
  const stale = 'outdated-panel-fixture';
  const newer = 'new-hand-edited-fixture';
  const explicit = 'explicit-cli-fixture';
  const base = `# Project memory\n- Retain this fixture fact.\n- Current project convention is ${stale}.\n`;
  const panel = base.replace(stale, newer);
  const proposed = `- Remember the new choice ${explicit}.\n`;
  const merged = `${panel}${proposed}`;
  const workspace = makeWorkspace({ [pathInProject]: base });
  const events = path.join(workspace, 'memory-conflict.jsonl');
  const cliEnv = explicitProviderFixtureEnv();
  let panelError;
  const provider = await startMockProvider([
    sseContent('Acknowledged the new choice.'), sseContent(`${base}${proposed}`),
    sseContent(merged), sseContent('Read the resulting project memory.'),
  ], 0, (requestIndex) => {
    // The first curator request already contains the baseline. Commit a panel
    // edit through a second native host before allowing the stale reply.
    if (requestIndex !== 1) return;
    try {
      const baseline = fixtureRpc(workspace, 'fs/readMemoryFile', { withRevision: true });
      if (baseline.content !== base || typeof baseline.revision !== 'string') throw new Error('Invalid panel baseline');
      fixtureRpc(workspace, 'fs/writeTextFile', {
        relativePath: pathInProject, content: panel, expectedMemory: { content: base, revision: baseline.revision },
      });
    } catch (error) {
      panelError = error;
    }
  });
  try {
    const args = [
      'run', '-p', 'openai', '-m', 'mock-model', '--api-key', 'k', '--base-url', provider.url,
      '--timeout-ms', '30000', '--tools-preset', 'default',
    ];
    const result = await runCli(workspace, [
      ...args, '--events-jsonl', events,
      `Please remember that my latest choice is ${explicit}.`,
    ], cliEnv);
    const firstCurator = JSON.stringify(provider.requests[1] ?? {});
    const retryCurator = JSON.stringify(provider.requests[2] ?? {});
    const disk = fs.readFileSync(path.join(workspace, pathInProject), 'utf8');
    const outcomes = readJsonl(events).filter((event) => event.type === 'memory.maintenance').map((event) => event.outcome);
    check('CLI memory conflict: a separate host advances the baseline before the first curator response', !panelError
      && firstCurator.includes('<current_memory>') && firstCurator.includes(stale) && firstCurator.includes(explicit),
    String(panelError ?? ''));
    check('CLI memory conflict: retries exactly once with fresh memory and explicit intent', provider.requests.length === 3
      && retryCurator.includes('<current_memory>') && retryCurator.includes(newer) && retryCurator.includes(explicit)
      && !retryCurator.includes(stale) && !(provider.requests[2]?.tools?.length > 0), `requests=${provider.requests.length}`);
    check('CLI memory conflict: saves both changes and discards the stale note', result.code === 0 && disk === merged
      && outcomes.length === 1 && outcomes[0] === 'updated',
    `code=${result.code} outcomes=${outcomes.join(',')} current=${disk.includes(newer)} new=${disk.includes(explicit)} ${result.stderr.slice(0, 200)}`);
    const count = provider.requests.length;
    const reopened = await runCli(workspace, [...args, '--mode', 'ask', 'What are the current preferences?'], cliEnv);
    const reopenedRequest = JSON.stringify(provider.requests[count] ?? {});
    check('CLI memory conflict: a fresh process sees both current preferences and omits the outdated one', reopened.code === 0
      && provider.requests.length === count + 1 && reopenedRequest.includes(newer) && reopenedRequest.includes(explicit)
      && !reopenedRequest.includes(stale), `code=${reopened.code}`);
  } finally {
    provider.close();
  }
}

async function scenarioNamedRoleplayMemory() {
  const memory = '# Shared workspace memory\n- workspace-memory-only-fixture\n';
  const ws = makeWorkspace({ '.CodePapr/MEMORY.md': memory });
  const sessionId = 'roleplay-memory-fixture';
  const cliEnv = explicitProviderFixtureEnv();
  fixtureRpc(ws, 'db/saveDesktopSession', {
    sessionId, expectedRevision: null,
    sessionJson: JSON.stringify({ id: sessionId, name: 'Private scene', provider: 'openai', model: 'mock-model', createdAt: 1 }),
    messagesJson: JSON.stringify([
      { id: 'story-user', role: 'user', content: 'fable-history-only-fixture', timestamp: 1, projectMemoryScope: 'roleplay' },
      { id: 'story-reply', role: 'assistant', content: 'The story continues.', timestamp: 2 },
    ]),
  });
  const provider = await startMockProvider([sseContent('The scene remains in this story.')]);
  try {
    const args = [
      'run', '--session-id', sessionId, '-p', 'openai', '-m', 'mock-model', '--api-key', 'k',
      '--base-url', provider.url, '--timeout-ms', '30000', '--tools-preset', 'default',
    ];
    const first = await runCli(ws, [...args, 'Please remember the fable ending.'], cliEnv);
    const request = JSON.stringify(provider.requests[0] ?? {});
    check('CLI continues the story without shared memory or a curator call', first.code === 0
      && provider.requests.length === 1 && request.includes('fable-history-only-fixture')
      && !request.includes('workspace-memory-only-fixture')
      && fs.readFileSync(path.join(ws, '.CodePapr', 'MEMORY.md'), 'utf8') === memory, `code=${first.code}`);
    fs.writeFileSync(path.join(ws, '.CodePapr', 'MEMORY.md'), memory + 'x'.repeat(64_000));
    const next = await runCli(ws, [...args, 'Continue the fable.'], cliEnv);
    const rows = JSON.parse(fixtureRpc(ws, 'db/loadSessionSnapshot', { sessionId }).messagesJson);
    check('fresh CLI retains the private scope and skips the oversized memory read', next.code === 0
      && !next.stderr.includes('project memory could not be read') && provider.requests.length === 2
      && rows.filter((row) => row.role === 'user').at(-1)?.projectMemoryScope === 'roleplay', `code=${next.code}`);
  } finally {
    provider.close();
  }
}

const scenarios = [
  ...transportScenarios({
    makeWorkspace, runCli, check, startMockProvider, sseContent, explicitProviderFixtureEnv, serverPath,
  }),
  ['completed run', scenarioCompletedRun],
  ['ask cannot write', scenarioAskCannotWrite],
  ['write conflict', scenarioWriteConflict],
  ['permission denied', scenarioPermissionDenied],
  ['tools-preset minimal', scenarioToolsPresetMinimal],
  ['tools-preset minimal rejects non-allowlist', scenarioToolsPresetMinimalRejectsNonAllowlist],
  ['tools-preset default surface', scenarioToolsPresetDefaultSurface],
  ['minimal prompt hygiene', scenarioMinimalPromptHygiene],
  ['default prompt in agent mode', () => scenarioDefaultPrompt('agent')],
  ['default prompt in plan mode', () => scenarioDefaultPrompt('plan')],
  ['allowlist grant', scenarioAllowlistGrant],
  ['session-id multi turn', scenarioSessionIdMultiTurn],
  ['named session: concurrent commits', scenarioConcurrentNamedSession],
  ['named session: unreadable history', scenarioUnreadableNamedSession],
  ['named session: archive compaction', scenarioNamedSessionCompaction],
  ['named session: archive desktop checkpoint', scenarioNamedSessionDesktopCheckpoint],
  ['yolo external write', scenarioYoloExternalWrite],
  ['provider 4xx', scenarioProvider4xx],
  ['timeout', scenarioTimeout],
  ['timeout mid-tool', scenarioTimeoutDuringTool],
  ['quoted shell command', scenarioQuotedShellCommand],
  ['unexpected sidecar exit', scenarioSidecarExit],
  ['project memory', scenarioProjectMemory],
  ['durable CLI memory', scenarioDurableMemory],
  ['CLI memory conflict retry', scenarioMemoryConflictRetry],
  ['named roleplay memory', scenarioNamedRoleplayMemory],
];

const filter = process.argv[2];
const selectedScenarios = filter ? scenarios.filter(([label]) => label.includes(filter)) : scenarios;
if (selectedScenarios.length === 0) {
  reportError(`No harness scenario matches: ${filter}`);
  process.exit(1);
}
for (const [label, scenario] of selectedScenarios) {
  log(`\n── ${label} ──`);
  try {
    await scenario();
  } catch (error) {
    check(label, false, String(error?.stack ?? error));
  }
}

log(`\nharness-smoke: ${failures === 0 ? 'ALL PASS' : `${failures} FAILURES`}`);
if (failures === 0) {
  fs.rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 5 });
} else {
  reportError(`Fixtures retained at ${fixtureRoot}`);
}
process.exit(failures === 0 ? 0 : 1);
