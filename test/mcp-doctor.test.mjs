import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { probeMcpServer } from '../src/probe.mjs';
import { auditProbeResult } from '../src/audit.mjs';
import { toSarif } from '../src/sarif.mjs';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, '..', 'bin', 'mcp-doctor.mjs');

function makeMockServerScript({ tools = [], polluteLines = [], exitEarlyCode = null, hang = false }) {
  return `
    const tools = ${JSON.stringify(tools)};
    const polluteLines = ${JSON.stringify(polluteLines)};
    const exitEarlyCode = ${JSON.stringify(exitEarlyCode)};
    const hang = ${JSON.stringify(hang)};

    for (const line of polluteLines) {
      process.stdout.write(line + '\\n');
    }

    if (exitEarlyCode !== null) {
      process.exit(exitEarlyCode);
    }

    if (hang) {
      setInterval(() => {}, 1000);
    } else {
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            process.stdout.write(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: '2024-11-05',
                capabilities: { tools: {} },
                serverInfo: { name: 'mock-mcp', version: '0.1.0' }
              }
            }) + '\\n');
          } else if (msg.method === 'tools/list') {
            process.stdout.write(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { tools }
            }) + '\\n');
          }
        }
      });
    }
  `;
}

describe('mcp-doctor probe, audit, and SARIF', () => {
  it('(a) clean MCP server passes with zero findings', async () => {
    const script = makeMockServerScript({
      tools: [
        {
          name: 'get_weather',
          description: 'Fetch current weather for a city',
          inputSchema: {
            type: 'object',
            properties: {
              city: {
                type: 'string',
                description: 'City name to look up',
              },
            },
            required: ['city'],
          },
        },
      ],
    });

    const probe = await probeMcpServer({
      command: process.execPath,
      args: ['-e', script],
      timeoutMs: 3000,
    });

    assert.equal(probe.completed, true);
    assert.equal(probe.timedOut, false);
    assert.deepEqual(probe.stdoutPollution, []);
    assert.equal(typeof probe.initLatencyMs, 'number');
    assert.equal(typeof probe.toolsListLatencyMs, 'number');

    const audit = auditProbeResult(probe);
    assert.equal(audit.ok, true);
    assert.equal(audit.summary.toolsCount, 1);
    assert.equal(audit.summary.errors, 0);
    assert.equal(audit.summary.warnings, 0);
    assert.deepEqual(audit.findings, []);
  });

  it('(b) stdout-polluted server triggers MCP001', async () => {
    const script = makeMockServerScript({
      polluteLines: ['Server starting on stdio...', '{"debug":true}'],
      tools: [
        {
          name: 'ping',
          description: 'Ping server',
          inputSchema: {
            type: 'object',
            properties: {},
          },
        },
      ],
    });

    const probe = await probeMcpServer({
      command: process.execPath,
      args: ['-e', script],
      timeoutMs: 3000,
    });

    assert.equal(probe.stdoutPollution.length, 2);
    const audit = auditProbeResult(probe);
    assert.equal(audit.ok, false);
    const mcp001 = audit.findings.filter((f) => f.ruleId === 'MCP001');
    assert.equal(mcp001.length, 1);
    assert.equal(mcp001[0].severity, 'error');
  });

  it('(c) server with $schema + oneOf + missing description triggers MCP003/MCP004/MCP006', async () => {
    const script = makeMockServerScript({
      tools: [
        {
          name: 'search_items',
          description: '',
          inputSchema: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            type: 'object',
            properties: {
              query: {
                oneOf: [{ type: 'string' }, { type: 'number' }],
              },
            },
          },
        },
      ],
    });

    const probe = await probeMcpServer({
      command: process.execPath,
      args: ['-e', script],
      timeoutMs: 3000,
    });

    const audit = auditProbeResult(probe);
    assert.equal(audit.ok, false);
    const ruleIds = new Set(audit.findings.map((f) => f.ruleId));
    assert.ok(ruleIds.has('MCP003'), 'expected MCP003');
    assert.ok(ruleIds.has('MCP004'), 'expected MCP004');
    assert.ok(ruleIds.has('MCP006'), 'expected MCP006');
  });

  it('(d) SARIF v2.1.0 output is valid', () => {
    const audit = auditProbeResult({
      completed: true,
      timedOut: false,
      unexpectedExit: false,
      initLatencyMs: 12,
      toolsListLatencyMs: 5,
      stdoutPollution: ['banner line'],
      tools: [
        {
          name: 'broken_tool',
          inputSchema: {
            $schema: 'http://json-schema.org/draft-07/schema#',
            type: 'object',
            properties: {
              mode: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            },
          },
        },
      ],
    });

    const sarif = toSarif(audit, 'node ./server.mjs');
    assert.equal(sarif.version, '2.1.0');
    assert.match(sarif.$schema, /sarif-schema-2\.1\.0\.json/);
    assert.equal(Array.isArray(sarif.runs), true);
    assert.equal(sarif.runs.length, 1);

    const run = sarif.runs[0];
    assert.equal(run.tool.driver.name, 'mcp-doctor');
    assert.equal(run.tool.driver.rules.length, 8);
    assert.equal(run.results.length, audit.findings.length);

    for (const result of run.results) {
      assert.ok(['error', 'warning', 'note'].includes(result.level));
      assert.equal(typeof result.ruleId, 'string');
      assert.equal(typeof result.message.text, 'string');
      assert.equal(result.locations[0].physicalLocation.artifactLocation.uri, 'node%20./server.mjs');
    }
  });

  it('triggers MCP002 on timeout and non-zero exit', async () => {
    const hangScript = makeMockServerScript({ hang: true });
    const timedOutProbe = await probeMcpServer({
      command: process.execPath,
      args: ['-e', hangScript],
      timeoutMs: 150,
    });
    assert.equal(timedOutProbe.timedOut, true);
    const timeoutAudit = auditProbeResult(timedOutProbe);
    assert.equal(timeoutAudit.ok, false);
    assert.ok(timeoutAudit.findings.some((f) => f.ruleId === 'MCP002'));

    const crashScript = makeMockServerScript({ exitEarlyCode: 2 });
    const crashProbe = await probeMcpServer({
      command: process.execPath,
      args: ['-e', crashScript],
      timeoutMs: 2000,
    });
    assert.equal(crashProbe.unexpectedExit, true);
    assert.equal(crashProbe.exitCode, 2);
    const crashAudit = auditProbeResult(crashProbe);
    assert.ok(crashAudit.findings.some((f) => f.ruleId === 'MCP002'));
  });

  it('triggers MCP005, MCP007, and MCP008', () => {
    const audit = auditProbeResult(
      {
        completed: true,
        timedOut: false,
        unexpectedExit: false,
        initLatencyMs: 5,
        toolsListLatencyMs: 3,
        stdoutPollution: [],
        tools: [
          {
            name: 'dup_tool',
            description: 'First',
            inputSchema: { type: 'string' },
          },
          {
            name: 'dup_tool',
            description: 'Second',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      },
      { maxTokens: 10 },
    );

    const ruleIds = new Set(audit.findings.map((f) => f.ruleId));
    assert.ok(ruleIds.has('MCP005'));
    assert.ok(ruleIds.has('MCP007'));
    assert.ok(ruleIds.has('MCP008'));
  });

  it('CLI supports --cmd, --format json/sarif, --fail-on, and --help', async () => {
    const helpRes = await execFileAsync(process.execPath, [CLI_PATH, '--help']);
    assert.match(helpRes.stdout, /mcp-doctor/);
    assert.match(helpRes.stdout, /--cmd/);

    const cleanScript = makeMockServerScript({
      tools: [
        {
          name: 'echo',
          description: 'Echo a message',
          inputSchema: {
            type: 'object',
            properties: {
              text: { type: 'string', description: 'Text to echo' },
            },
          },
        },
      ],
    });
    const b64 = Buffer.from(cleanScript, 'utf8').toString('base64');
    const cmd = `${process.execPath} -e "eval(Buffer.from('${b64}','base64').toString('utf8'))"`;

    const jsonRes = await execFileAsync(process.execPath, [
      CLI_PATH,
      '--cmd',
      cmd,
      '--format',
      'json',
    ]);
    const parsed = JSON.parse(jsonRes.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.summary.toolsCount, 1);

    const sarifRes = await execFileAsync(process.execPath, [
      CLI_PATH,
      '--cmd',
      cmd,
      '--format',
      'sarif',
    ]);
    const sarifParsed = JSON.parse(sarifRes.stdout);
    assert.equal(sarifParsed.version, '2.1.0');

    const badScript = makeMockServerScript({
      tools: [
        {
          name: 'bad_tool',
          inputSchema: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            type: 'object',
            properties: {},
          },
        },
      ],
    });
    const badB64 = Buffer.from(badScript, 'utf8').toString('base64');
    const badCmd = `${process.execPath} -e "eval(Buffer.from('${badB64}','base64').toString('utf8'))"`;

    await assert.rejects(
      execFileAsync(process.execPath, [CLI_PATH, '--cmd', badCmd, '--fail-on', 'error']),
      (err) => err.code === 1,
    );

    const noFailRes = await execFileAsync(process.execPath, [
      CLI_PATH,
      '--cmd',
      badCmd,
      '--fail-on',
      'none',
      '--format',
      'json',
    ]);
    const badParsed = JSON.parse(noFailRes.stdout);
    assert.equal(badParsed.ok, false);
    assert.ok(badParsed.summary.errors > 0);
  });
});
