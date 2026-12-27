#!/usr/bin/env node

import { probeMcpServer } from '../src/probe.mjs';
import { auditProbeResult } from '../src/audit.mjs';
import { toSarif } from '../src/sarif.mjs';

const VERSION = '0.1.0';

function printHelp() {
  process.stdout.write(`mcp-doctor v${VERSION}
Audit a Model Context Protocol (MCP) stdio server for protocol and tool-schema issues.

Usage:
  mcp-doctor --cmd "<command>" [options]
  mcp-doctor [options] -- <command> [args...]

Options:
  --cmd <command>          Shell command to start the MCP stdio server
  --timeout <ms>           Handshake + tools/list timeout in ms (default: 5000)
  --max-tokens <n>         Token budget threshold for tools/list (default: 4000)
  --format <fmt>           Output format: text | json | sarif (default: text)
  --fail-on <level>        Exit 1 threshold: error | warn | none (default: error)
  -h, --help               Show this help message
  -v, --version            Show version

Examples:
  mcp-doctor --cmd "node ./server.mjs"
  mcp-doctor --cmd "npx -y @modelcontextprotocol/server-filesystem /tmp" --format sarif > mcp.sarif
  mcp-doctor --fail-on warn -- node ./server.mjs --stdio
`);
}

function parseArgs(argv) {
  const opts = {
    cmd: null,
    passthrough: null,
    timeout: 5000,
    maxTokens: 4000,
    format: 'text',
    failOn: 'error',
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === '--') {
      opts.passthrough = argv.slice(i + 1);
      break;
    }

    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }

    if (arg === '-v' || arg === '--version') {
      opts.version = true;
      continue;
    }

    let key = arg;
    let value;
    const eqIdx = arg.indexOf('=');
    if (arg.startsWith('--') && eqIdx !== -1) {
      key = arg.slice(0, eqIdx);
      value = arg.slice(eqIdx + 1);
    }

    const takeValue = () => {
      if (value !== undefined) return value;
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for option ${key}`);
      }
      i += 1;
      return argv[i];
    };

    switch (key) {
      case '--cmd':
        opts.cmd = takeValue();
        break;
      case '--timeout': {
        const raw = takeValue();
        const parsed = Number(raw);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          throw new Error(`Invalid --timeout value "${raw}": must be a positive integer`);
        }
        opts.timeout = parsed;
        break;
      }
      case '--max-tokens': {
        const raw = takeValue();
        const parsed = Number(raw);
        if (!Number.isInteger(parsed) || parsed < 0) {
          throw new Error(`Invalid --max-tokens value "${raw}": must be a non-negative integer`);
        }
        opts.maxTokens = parsed;
        break;
      }
      case '--format': {
        const raw = takeValue();
        if (!['text', 'json', 'sarif'].includes(raw)) {
          throw new Error(`Invalid --format value "${raw}": expected text, json, or sarif`);
        }
        opts.format = raw;
        break;
      }
      case '--fail-on': {
        const raw = takeValue();
        if (!['error', 'warn', 'none'].includes(raw)) {
          throw new Error(`Invalid --fail-on value "${raw}": expected error, warn, or none`);
        }
        opts.failOn = raw;
        break;
      }
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

function formatTextReport(audit, targetLabel) {
  const { summary, findings } = audit;
  const status = audit.ok ? 'PASS' : 'FAIL';
  const initStr = summary.initLatencyMs !== null ? `${summary.initLatencyMs}ms` : 'n/a';
  const listStr = summary.toolsListLatencyMs !== null ? `${summary.toolsListLatencyMs}ms` : 'n/a';

  const lines = [
    `mcp-doctor ${status} — ${targetLabel}`,
    `Tools: ${summary.toolsCount} | Est. Tokens: ${summary.totalTokens} | Init: ${initStr} | tools/list: ${listStr}`,
    `Errors: ${summary.errors} | Warnings: ${summary.warnings}`,
  ];

  if (findings.length === 0) {
    lines.push('No issues found.');
  } else {
    lines.push('');
    for (const f of findings) {
      const level = f.severity === 'error' ? 'ERROR' : 'WARN ';
      const scope = f.tool ? ` (${f.tool})` : '';
      lines.push(`[${level}] ${f.ruleId}${scope}: ${f.message}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\nRun "mcp-doctor --help" for usage.\n`);
    process.exitCode = 2;
    return;
  }

  if (opts.help) {
    printHelp();
    return;
  }

  if (opts.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  let command;
  let args;
  let targetLabel;

  if (opts.cmd && opts.cmd.trim() !== '') {
    if (process.platform === 'win32') {
      command = process.env.ComSpec || 'cmd.exe';
      args = ['/d', '/s', '/c', opts.cmd];
    } else {
      command = '/bin/sh';
      args = ['-c', opts.cmd];
    }
    targetLabel = opts.cmd;
  } else if (opts.passthrough && opts.passthrough.length > 0) {
    [command, ...args] = opts.passthrough;
    targetLabel = opts.passthrough.join(' ');
  } else {
    process.stderr.write('Error: Missing required --cmd "<command>" option.\nRun "mcp-doctor --help" for usage.\n');
    process.exitCode = 2;
    return;
  }

  const probeResult = await probeMcpServer({
    command,
    args,
    timeoutMs: opts.timeout,
  });

  const auditResult = auditProbeResult(probeResult, {
    maxTokens: opts.maxTokens,
  });

  if (opts.format === 'json') {
    process.stdout.write(`${JSON.stringify(auditResult, null, 2)}\n`);
  } else if (opts.format === 'sarif') {
    const sarif = toSarif(auditResult, targetLabel);
    process.stdout.write(`${JSON.stringify(sarif, null, 2)}\n`);
  } else {
    process.stdout.write(formatTextReport(auditResult, targetLabel));
  }

  if (opts.failOn === 'error' && auditResult.summary.errors > 0) {
    process.exitCode = 1;
  } else if (
    opts.failOn === 'warn' &&
    (auditResult.summary.errors > 0 || auditResult.summary.warnings > 0)
  ) {
    process.exitCode = 1;
  }
}

await main();
