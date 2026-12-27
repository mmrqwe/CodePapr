// @vitest-environment node

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const uiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const sidecarPath = path.join(uiDir, 'dist-sidecar/agent-runtime.mjs');

describe('agent sidecar stdio', () => {
  it('recovers after malformed input and answers split and batched pings over NDJSON', async () => {
    if (!existsSync(sidecarPath)) {
      throw new Error('dist-sidecar/agent-runtime.mjs missing; run npm run build:sidecar');
    }
    const child = spawn(process.execPath, [sidecarPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`sidecar ping timeout; stderr=${stderr}`));
      }, 8000);
      let stderr = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        output += chunk;
        if (output.endsWith('\n') && output.split('"type":"pong"').length === 4) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      const large = Buffer.from(JSON.stringify({ type: 'ping', text: '图 🙂'.repeat(64_000) }));
      const split = large.indexOf('🙂') + 1;
      child.stdin?.write('{"type":"ping"}\n \n{invalid}\r\n');
      child.stdin?.write(large.subarray(0, split));
      child.stdin?.write(large.subarray(split));
      child.stdin?.write('\r\n{"type":"ping"}\n');
    });
    child.kill('SIGTERM');
    expect(output.trim().split('\n').map(line => JSON.parse(line).type)).toEqual([
      'pong', 'worker-diagnostic', 'pong', 'pong',
    ]);
  }, 15_000);
});
