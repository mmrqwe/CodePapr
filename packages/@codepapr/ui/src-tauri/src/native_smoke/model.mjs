// Local, single-use OpenAI-compatible model for the Windows native test.
// No request bodies or credentials leave this process.
import http from 'node:http';
import fs from 'node:fs';
import process from 'node:process';
import console from 'node:console';
import { setTimeout } from 'node:timers';
import { Buffer } from 'node:buffer';
import listenForFetch from '../../../../../../scripts/smoke-http.mjs';

// Drive both mutations through the Worker bridge and verify the actual files,
// not just a successful-looking tool response.
function liteEdit(messages, tools) {
  const names = tools.map(t => t.function?.name);
  if (['lsp', 'lsp_edit', 'diagnostics'].some(name => names.includes(name)) ||
      ['write', 'edit', 'git', 'bash'].some(name => !names.includes(name))) {
    throw new Error('Unexpected Lite tools: ' + names.join(', '));
  }
  const seen = id => messages.some(m => m.role === 'tool' && m.tool_call_id === id);
  const call = (id, name, args) => ({ tool_calls: [{ index: 0, id, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }] });
  const relativePath = 'worker-test.ts';
  if (!seen('write-2')) return call('write-2', 'write', { relativePath, content: 'export const x = 1;' });
  const content = fs.readFileSync('CodePapr/Default Project/' + relativePath, 'utf8');
  if (!seen('edit-3')) {
    if (content !== 'export const x = 1;') throw new Error('Incorrect Worker write');
    return call('edit-3', 'edit', { relativePath, search: 'x = 1', replace: 'x = 2' });
  }
  if (content !== 'export const x = 2;') throw new Error('Incorrect Worker edit');
}

function responses(req, res, request) {
  const { input, stream, model, tools, reasoning } = request;
  if (model !== 'gpt-6.3-astra' || req.headers.authorization !== 'Bearer fixture-responses') {
    throw new Error('Unexpected profile after switching models');
  }
  if (!stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'completed', output_text: 'Fixture' }));
    return;
  }
  if (reasoning?.effort !== 'medium' || !tools?.some(t => t.type === 'function' && t.name === 'read')) {
    throw new Error('Unexpected Responses options');
  }
  const turns = input.filter(item => item.role === 'user' || item.role === 'assistant');
  const order = turns.map(item => JSON.stringify(item.content));
  const follow = order.some(item => item.includes('second-requests-229'));
  const expected = follow ? ['first-requests-838', 'Native response one 🚀', 'second-requests-229'] : ['first-requests-838'];
  const matches = order.filter(item => expected.some(value => item.includes(value)));
  if (matches.length !== expected.length || !matches.every((item, i) => item.includes(expected[i]))) {
    throw new Error('Responses history missing, repeated or out of order');
  }
  const part = follow ? 'two 中文' : 'one 🚀';
  const events = [
    { type: 'response.output_text.delta', delta: 'Native response ' },
    { type: 'response.output_text.delta', delta: part },
    { type: 'response.completed', response: {
      id: follow ? 'turn-2' : 'turn-1', status: 'completed',
      usage: { input_tokens: 15, output_tokens: 5, total_tokens: 20 },
    } },
  ];
  fs.appendFileSync('model-check.txt', follow ? 'followup\n' : 'responses\n');
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  const frame = Buffer.from(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
  const split = frame.indexOf(follow ? '中文' : '🚀') + 1;
  res.write(frame.subarray(0, split));
  setTimeout(() => res.end(frame.subarray(split)), 30);
}

const server = http.createServer(async (req, res) => {
  if (req.method !== 'POST' || !['/v1/chat/completions', '/v1/responses'].includes(req.url)) {
    res.writeHead(404).end();
    return;
  }
  try {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const request = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (req.url === '/v1/responses') return responses(req, res, request);
    const { model, messages, stream, tools } = request;
    const tool = messages.find(m => m.role === 'tool' && m.tool_call_id === 'read-1');
    const prompts = messages.filter(m => m.role === 'user' && JSON.stringify(m.content).includes('native-question-764'));
    let message = { content: 'Local fixture' };
    const read = tools?.find(t => ['read', 'workspace_read_file'].includes(t.function?.name));
    if (prompts.length && model === 'native-local' && stream && (tool || read)) {
      if (prompts.length !== 1) throw new Error('Repeated current prompt');
      if (!tool) {
        message = { tool_calls: [{ index: 0, id: 'read-1', type: 'function', function: {
          name: read.function.name, arguments: JSON.stringify({ relativePath: '原生验证.txt' }),
        } }] };
        fs.appendFileSync('model-check.txt', 'read\n');
      } else {
        if (!JSON.stringify(tool.content).includes('中文 🚀')) throw new Error('Incorrect read output');
        const next = process.env.CODEPAPR_NATIVE_LITE === 'true' && liteEdit(messages, tools);
        message = next || { content: 'native-answer-914 中文 🚀' };
        if (!next) fs.appendFileSync('model-check.txt', 'answer\n');
      }
    }
    const packet = {
      id: 'fixture-response', model,
      choices: [{ index: 0, finish_reason: message.tool_calls ? 'tool_calls' : 'stop',
        [stream ? 'delta' : 'message']: { role: 'assistant', ...message } }],
    };
    if (!stream) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(packet));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    const frame = Buffer.from('data: ' + JSON.stringify(packet) + '\r\n\r\ndata: [DONE]\r\n\r\n');
    const split = Math.max(1, frame.indexOf('🚀') + 1);
    res.write(frame.subarray(0, split));
    setTimeout(() => res.end(frame.subarray(split)), 30);
  } catch (error) {
    console.error('[native model]', error.message);
    res.writeHead(400).end('invalid native fixture request');
  }
});

fs.writeFileSync('model.port', String(await listenForFetch(server)));
process.stdin.resume();
process.stdin.once('end', () => server.close());
