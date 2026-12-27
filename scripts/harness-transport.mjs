import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { smokeEnv } from './smoke-env.mjs';

// Use real CLI and host processes. Only the model replies are scripted.
export function transportScenarios({
  makeWorkspace, runCli, check, startMockProvider, sseContent, explicitProviderFixtureEnv, serverPath,
}) {
  const modelFlags = (provider) => [
    '-p', 'openai', '-m', 'mock-model', '--api-key', 'k', '--base-url', provider.url,
  ];

  async function legacyChat() {
    const workspace = makeWorkspace({});
    const env = explicitProviderFixtureEnv();
    const provider = await startMockProvider([
      sseContent('chat-正常'),
      sseContent('chat-raw'),
      { status: 400, body: { error: { message: 'fixture-bad-request', type: 'invalid_request_error' } } },
    ]);
    try {
      const args = ['--json', 'chat', ...modelFlags(provider), 'hello'];
      const success = await runCli(workspace, args, env);
      check('chat: successful JSON response', success.code === 0
        && JSON.parse(success.stdout).response === 'chat-正常', success.stderr);
      const users = provider.requests[0]?.messages?.filter(message => message.role === 'user');
      check('chat: the model receives the current prompt exactly once',
        users?.length === 1 && users[0].content === 'hello', JSON.stringify(users));
      const raw = await runCli(workspace, ['chat', '--raw', ...modelFlags(provider), 'inspect'], env);
      const frames = raw.stdout.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
      const context = frames.find(frame => frame.event?.type === 'request-context')?.event;
      check('chat --raw: preserves the debug text, structured context and final response',
        raw.code === 0 && context?.snapshot?.messages?.at(-1)?.content === 'inspect'
        && JSON.parse(context.content).messages?.at(-1)?.content === 'inspect'
        && frames.at(-1)?.response?.content === 'chat-raw', raw.code === 0 ? '' : raw.stderr);
      const failure = await runCli(workspace, args, env);
      check('chat: provider failure exits nonzero and preserves the message',
        failure.code === 1 && failure.stderr.includes('fixture-bad-request'),
        `code=${failure.code} ${failure.stderr}`);
    } finally {
      provider.close();
    }
  }

  async function concurrentClients() {
    const env = explicitProviderFixtureEnv();
    const portFile = join(env.HOME, 'port');
    const token = randomBytes(32).toString('hex');
    const host = spawn(serverPath, ['--port', '0', '--auth-stdin', '--port-file', portFile], {
      env: smokeEnv(env.HOME, env),
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    const closed = once(host, 'close');
    let diagnostics = '';
    host.stderr.on('data', chunk => { diagnostics += chunk; });
    host.stdin.end(token);

    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const a = await startMockProvider([sseContent('response-alpha')], 0, gate);
    const b = await startMockProvider([sseContent('response-beta')]);
    let first;
    try {
      let port;
      for (let retry = 0; retry < 200 && host.exitCode === null; retry++) {
        try { port = Number(readFileSync(portFile, 'utf8')); } catch { /* starting */ }
        if (port) break;
        await delay(50);
      }
      if (!port) throw new Error(`TCP host startup failed. ${diagnostics}`);
      const run = (model, text) => runCli(makeWorkspace({}), [
        'run', '--mode', 'ask', '--tools-preset', 'minimal', ...modelFlags(model),
        '--timeout-ms', '30000', text,
      ], { ...env, CODEPAPR_AUTH_TOKEN: token, CODEPAPR_SERVER_URL: `127.0.0.1:${port}` });
      first = run(a, 'alpha');
      if (!await Promise.race([a.firstRequest, first.then(() => null)])) {
        throw new Error(`First CLI exited before its request. ${(await first).stderr}`);
      }
      const second = await run(b, 'beta');
      check('TCP: second client can finish while the first is streaming',
        second.code === 0 && second.stdout.includes('response-beta') && !second.stdout.includes('response-alpha'),
        `code=${second.code} ${second.stderr}`);
      release();
      const result = await first;
      check('TCP: closing the second client leaves the first runtime intact',
        result.code === 0 && result.stdout.includes('response-alpha') && !result.stdout.includes('response-beta'),
        `code=${result.code} ${result.stderr}`);
    } finally {
      release();
      a.close();
      b.close();
      if (host.exitCode === null) host.kill();
      await closed;
      await first;
    }
  }

  async function repeatedToolIds() {
    const workspace = makeWorkspace({ 'first.txt': 'first-result', 'second.txt': 'second-result' });
    const env = explicitProviderFixtureEnv();
    const usage = { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 40 }, completion_tokens: 7 };
    const reads = (...paths) => JSON.stringify({ id: 'fixture', usage, choices: [{
      index: 0, finish_reason: 'tool_calls', delta: { tool_calls: paths.map((relativePath, index) => ({
        index, id: 'reused', type: 'function', function: { name: 'read', arguments: JSON.stringify({ relativePath }) },
      })) },
    }] });
    const provider = await startMockProvider([
      reads('first.txt', 'first.txt'), reads('second.txt'), sseContent('two reads'),
      reads('first.txt', 'second.txt'), sseContent('reopened'),
    ]);
    const run = prompt => runCli(workspace, [
      '--json', 'run', '--session-id', 'tool-ids', '--mode', 'ask', '--tools-preset', 'minimal',
      ...modelFlags(provider), '--timeout-ms', '15000', prompt,
    ], env);
    const results = index => provider.requests[index].messages.filter(row => row.role === 'tool');
    try {
      const ok = await run('read both');
      const calls = JSON.parse(ok.stdout).toolCalls;
      check('tool IDs: duplicate within one reply runs once, next round can reuse its ID',
        ok.code === 0 && calls.length === 2 && calls.every(call => call.name === 'read' && call.ok)
        && results(1).length === 1 && results(2).length === 2 && results(2).every(row => row.tool_call_id === 'reused')
        && results(2)[0].content.includes('first-result') && results(2)[1].content.includes('second-result'), ok.stderr);
      const bad = await run('conflicting-batch');
      const rejected = JSON.parse(bad.stdout);
      check('tool IDs: conflicting arguments fail before dispatch',
        bad.code === 1 && bad.stderr.includes('工具调用 ID') && rejected.toolCalls.length === 0);
      check('usage: a rejected batch still reports the model response once',
        rejected.usage?.calls === 1 && rejected.usage.newInputTokens === 60
        && rejected.usage.cacheReadTokens === 40 && rejected.usage.outputTokens === 7, JSON.stringify(rejected.usage));
      const reopened = await run('recover');
      check('tool IDs: retry reopens the two good results without replaying a rejected batch',
        reopened.code === 0 && provider.requests.length === 5 && results(4).length === 2
        && !JSON.stringify(provider.requests[4].messages).includes('conflicting-batch'), reopened.stderr);
    } finally {
      provider.close();
    }
  }

  async function malformedToolStream() {
    const workspace = makeWorkspace({ 'first.txt': 'original', '第二份.txt': '原文' });
    const env = explicitProviderFixtureEnv();
    const frame = calls => JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: calls } }] });
    const content = (index, args, start = false) => ({
      index, ...(start ? { id: 'write-' + index, type: 'function' } : {}),
      function: { ...(start ? { name: 'write' } : {}), arguments: args },
    });
    const damaged = [
      frame([content(0, '{"relativePath":"first.txt","content":"changed"}', true),
        content(1, '{"relativePath":"第二份.txt","content":"开始', true)]),
      // An incomplete SSE frame. Dropping it would leave valid JSON and lose
      // part of the write, even though the gateway still sends [DONE].
      frame([content(1, '中间内容')]).slice(0, -1),
      frame([content(1, '结尾"}')]),
    ].join('\n\ndata: ');
    const provider = await startMockProvider([damaged, sseContent('recovered')]);
    const run = prompt => runCli(workspace, [
      '--json', 'run', '--session-id', 'broken-writes', '--mode', 'agent',
      ...modelFlags(provider), '--timeout-ms', '15000', prompt,
    ], env);
    try {
      const failed = await run('damaged-stream');
      check('damaged tool stream: fails before dispatching either write',
        failed.code === 1 && JSON.parse(failed.stdout).toolCalls.length === 0 && provider.requests.length === 1,
        'exit=' + failed.code);
      check('damaged tool stream: both files retain their original text',
        readFileSync(join(workspace, 'first.txt'), 'utf8') === 'original'
        && readFileSync(join(workspace, '第二份.txt'), 'utf8') === '原文');
      const reopened = await run('retry');
      check('damaged tool stream: reopening never replays a rejected write',
        reopened.code === 0 && provider.requests.length === 2
        && !provider.requests[1].messages.some(row => row.tool_calls?.length || row.role === 'tool'),
        reopened.stderr);
    } finally {
      provider.close();
    }
  }

  async function terminalToolReplies() {
    const workspace = makeWorkspace({ 'draft.txt': 'original' });
    const env = explicitProviderFixtureEnv();
    const frame = (delta, finish_reason = 'stop') => JSON.stringify({
      choices: [{ index: 0, delta, finish_reason }],
    });
    const write = { tool_calls: [{
      index: 0, id: 'write-1', type: 'function',
      function: { name: 'write', arguments: '{"relativePath":"draft.txt","content":"stale"}' },
    }] };
    const blocked = [
      frame(write, 'content_filter'),
      frame(write, 'error'),
      frame(write, 'tool_calls') + '\n\ndata: ' + frame({}, 'content_filter'),
      frame({ ...write, refusal: 'cannot comply' }),
    ];
    const refusal = 'Unable to help with that request.';
    const provider = await startMockProvider([...blocked, frame({ refusal }), sseContent('reopened')]);
    const run = prompt => runCli(workspace, [
      '--json', 'run', '--session-id', 'terminal-state', '--mode', 'agent',
      ...modelFlags(provider), '--timeout-ms', '15000', prompt,
    ], env);
    try {
      for (let i = 0; i < blocked.length; ++i) {
        const result = await run('blocked-' + i);
        check('terminal tool replies: rejected write #' + i + ' never runs or retries',
          result.code === 1 && JSON.parse(result.stdout).toolCalls.length === 0
          && provider.requests.length === i + 1
          && readFileSync(join(workspace, 'draft.txt'), 'utf8') === 'original', result.stderr);
      }
      const refused = await run('plain refusal');
      check('terminal tool replies: a plain refusal is shown without retry',
        refused.code === 0 && JSON.parse(refused.stdout).finalText === refusal
        && provider.requests.length === blocked.length + 1, refused.stderr);
      const reopened = await run('resume');
      const history = provider.requests.at(-1).messages;
      check('terminal tool replies: reopening preserves only the plain refusal',
        reopened.code === 0 && provider.requests.length === blocked.length + 2
        && history.filter(row => row.role === 'assistant' && row.content === refusal).length === 1
        && !history.some(row => row.role === 'tool' || row.tool_calls?.length
          || (row.role === 'user' && /blocked-[0-3]/.test(JSON.stringify(row.content)))), reopened.stderr);
    } finally {
      provider.close();
    }
  }

  async function confirmedUsage() {
    const workspace = makeWorkspace({ 'a.txt': 'first', 'b.txt': 'second' });
    const env = explicitProviderFixtureEnv();
    const read = (path, input, cached, output) => JSON.stringify({
      choices: [{ index: 0, delta: { tool_calls: [{
        index: 0, id: 'read-' + path, type: 'function',
        function: { name: 'read', arguments: JSON.stringify({ path }) },
      }] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: input, prompt_tokens_details: { cached_tokens: cached }, completion_tokens: output },
    });
    const provider = await startMockProvider([
      read('a.txt', 100, 40, 7), read('b.txt', 120, 30, 11),
      { status: 400, body: { error: { message: 'fixture provider error' } } },
    ]);
    try {
      const failed = await runCli(workspace, [
        '--json', 'run', ...modelFlags(provider), '--timeout-ms', '15000', 'read both',
      ], env);
      const stats = JSON.parse(failed.stdout).usage;
      check('confirmed usage: a later error preserves both completed requests without an event file',
        failed.code === 1 && provider.requests.length === 3 && stats?.calls === 2
        && stats.newInputTokens === 150 && stats.cacheReadTokens === 70 && stats.outputTokens === 18,
        JSON.stringify(stats));
    } finally {
      provider.close();
    }
  }

  async function traceFiles() {
    const workspace = makeWorkspace({});
    const env = explicitProviderFixtureEnv();
    const events = join(workspace, 'trace.jsonl');
    const out = join(workspace, 'result.json');
    const provider = await startMockProvider([sseContent('saved')]);
    const args = ['run', '--mode', 'ask', ...modelFlags(provider), '--timeout-ms', '8000'];
    try {
      writeFileSync(events, '{"type":"previous"}');
      const complete = await runCli(workspace, [...args, '--events-jsonl', events, '--result-json', out, 'hello'], env);
      const lines = readFileSync(events, 'utf8').trim().split('\n').map(JSON.parse);
      const result = JSON.parse(readFileSync(out, 'utf8'));
      check('trace: a second run appends to the file', lines[0].type === 'previous');
      check('trace: generated session ids match the result document', complete.code === 0 && result.sessionId
        && lines.length > 2 && lines.filter(line => line.v === 1).every(line => line.sessionId === result.sessionId));
      const missing = await runCli(workspace, [...args, '--result-json', workspace, 'hello'], env);
      check('trace: an unwritable result is reported as failure', missing.code === 1 && !!missing.stderr.trim());
      const collision = await runCli(workspace, [...args, '--events-jsonl', events, '--result-json', events, 'hello'], env);
      check('trace: conflicting paths cannot destroy the trace', collision.code === 1
        && readFileSync(events, 'utf8').startsWith('{"type":"previous"}'));
      const damaged = readFileSync(events, 'utf8') + '{"type":"tool.start","arguments":"未写完';
      writeFileSync(events, damaged);
      const beforeRetry = provider.requests.length;
      const interrupted = await runCli(workspace, [...args, '--events-jsonl', events, 'again'], env);
      check('trace: an interrupted final row is preserved and stops the next request',
        interrupted.code === 1 && interrupted.stderr.includes('--events-jsonl')
        && readFileSync(events, 'utf8') === damaged && provider.requests.length === beforeRetry);
    } finally {
      provider.close();
    }
  }

  async function interruptedStream() {
    const workspace = makeWorkspace({
      'mock.mjs': `
        import { createInterface } from 'node:readline';
        const emit = frame => console.log(JSON.stringify(frame));
        for await (const line of createInterface({ input: process.stdin })) {
          const {type, payload} = JSON.parse(line);
          if (type === 'harness/ping') emit({type:'harness-pong'});
          if (type === 'harness/init') emit({type:'harness-ready', toolNames:[]});
          if (type === 'harness/run') {
            const {requestId} = payload;
            for (const event of [
              {type:'content-delta',delta:'old'},
              {type:'tool-call-start',toolCallId:'discarded',toolName:'read',arguments:{}},
              {type:'stream-restart',attempt:2,maxRetries:3},
              {type:'content-delta',delta:'recovered'},
              {type:'tool-call-start',toolCallId:'r1',toolName:'read',arguments:{}},
              {type:'assistant-round-complete',round:1,hasToolCalls:true},
              {type:'tool-call-start',toolCallId:'r1',toolName:'read',arguments:{path:'file'}},
              {type:'tool-call-end',toolCallId:'r1',toolName:'read',success:true},
              {type:'tool-call-end',toolCallId:'r1',toolName:'read',success:true},
              {type:'assistant-round-start',round:2},
              {type:'tool-call-start',toolCallId:'r1',toolName:'read',arguments:{}},
              {type:'assistant-round-complete',round:2,hasToolCalls:true},
              {type:'tool-call-start',toolCallId:'r1',toolName:'read',arguments:{path:'next'}},
              {type:'tool-call-end',toolCallId:'r1',toolName:'read',success:false},
              {type:'tool-call-end',toolCallId:'r1',toolName:'read',success:false},
            ]) emit({type:'stream',requestId,event});
            emit({type:'tool-request',requestId,toolRequestId:'req-1',toolName:'future_ui_only',arguments:{}});
          }
          if (type === 'tool-response' && payload.toolRequestId === 'req-1' && payload.success === false) {
            emit({type:'result',requestId:payload.requestId,response:{content:'recovered'}});
          }
          if (type === 'cancel-session') process.exit(1);
        }
      `,
    });
    const events = join(workspace, 'events.jsonl');
    const output = join(workspace, 'result.json');
    const result = await runCli(workspace, [
      'run', '--mode', 'ask', ...modelFlags({url: 'http://127.0.0.1:1/v1'}),
      '--events-jsonl', events, '--result-json', output, '--timeout-ms', '3500', 'test',
    ], { ...explicitProviderFixtureEnv(), CODEPAPR_AGENT_SIDECAR_SCRIPT: join(workspace, 'mock.mjs') });
    const lines = readFileSync(events, 'utf8').trim().split('\n').map(JSON.parse);
    check('trace: restart identifies discarded deltas',
      lines.some(line => line.type === 'message.restart' && line.attempt === 2 && line.maxRetries === 3));
    const toolEvents = lines.filter(line => line.type === 'tool.start' || line.type === 'tool.end');
    const {toolCalls} = JSON.parse(readFileSync(output, 'utf8'));
    check('trace: only executed tools survive retry and repeated acknowledgements',
      toolEvents.length === 4 && toolEvents.every(line => line.toolCallId === 'r1')
      && toolEvents[0].arguments?.path === 'file' && toolEvents[1].type === 'tool.end'
      && toolEvents[2].arguments?.path === 'next' && toolEvents[3].type === 'tool.end');
    check('trace: run result counts the same tools as the trace',
      toolCalls.length === 2 && toolCalls.every(call => call.name === 'read')
      && toolCalls[0].ok && !toolCalls[1].ok);
    check('trace: unhandled tools get an immediate rejection', result.code === 0 && result.stdout.trim() === 'recovered'
      && lines.some(line => line.name === 'tool.unsupported' && line.payload?.toolName === 'future_ui_only'));
  }

  return [
    ['trace files', traceFiles],
    ['trace interrupted stream', interruptedStream],
    ['legacy chat transport', legacyChat],
    ['repeated tool IDs', repeatedToolIds],
    ['damaged tool stream', malformedToolStream],
    ['terminal tool replies', terminalToolReplies],
    ['confirmed usage', confirmedUsage],
    ['shared TCP transport', concurrentClients],
  ];
}
