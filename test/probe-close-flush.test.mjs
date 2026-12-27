import test from 'node:test';
import assert from 'node:assert/strict';
import { probeMcpServer } from '../src/probe.mjs';

test('probeMcpServer flushes final tools/list JSON-RPC line without trailing newline on exit 0', async () => {
  const inlineServer = `
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split('\\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }) + '\\n');
        } else if (msg.method === 'tools/list') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }));
          process.exit(0);
        }
      }
    });
  `;
  const res = await probeMcpServer({
    command: process.execPath,
    args: ['-e', inlineServer],
    timeoutMs: 3000,
  });
  assert.equal(res.completed, true);
  assert.equal(res.unexpectedExit, false);
  assert.equal(res.error, null);
  assert.equal(res.exitCode, 0);
});
