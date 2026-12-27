import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';

function isJsonRpcMessage(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    value.jsonrpc === '2.0'
  );
}

function killProcessTree(child) {
  if (!child || child.killed || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const pid = child.pid;
  const sendSignal = (sig) => {
    if (process.platform !== 'win32' && typeof pid === 'number' && pid > 0) {
      try {
        process.kill(-pid, sig);
        return;
      } catch {
        // Fall through to direct child.kill if process group does not exist
      }
    }
    try {
      child.kill(sig);
    } catch {
      // Ignore already exited errors
    }
  };

  sendSignal('SIGTERM');
  const forceKillTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      sendSignal('SIGKILL');
    }
  }, 200);
  forceKillTimer.unref();
}

export async function probeMcpServer({
  command,
  args = [],
  env = {},
  timeoutMs = 5000,
}) {
  if (!command || typeof command !== 'string') {
    throw new TypeError('probeMcpServer requires a non-empty command string');
  }

  const stdoutPollution = [];
  const stderrLines = [];
  let tools = [];
  let serverInfo = null;
  let protocolVersion = null;
  let initLatencyMs = null;
  let toolsListLatencyMs = null;
  let error = null;
  let exitCode = null;
  let signal = null;
  let timedOut = false;
  let completed = false;
  let unexpectedExit = false;

  const safeEnv = {
    PATH: process.env.PATH || '',
    HOME: process.env.HOME || '',
    LANG: process.env.LANG || 'C.UTF-8',
    NODE_ENV: process.env.NODE_ENV || 'production',
    ...env,
  };

  const child = spawn(command, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: safeEnv,
    detached: process.platform !== 'win32',
  });

  // Prevent unhandled EPIPE if child closes stdin early
  child.stdin.on('error', () => {});

  return await new Promise((resolve) => {
    let settled = false;
    let phase = 'initialize';
    let stdoutBuffer = '';
    let stderrBuffer = '';
    let initStart = 0;
    let toolsStart = 0;

    const timer = setTimeout(() => {
      timedOut = true;
      error = `Timed out after ${timeoutMs}ms waiting for ${phase} response`;
      finish();
    }, timeoutMs);
    timer.unref();

    const flushBuffers = () => {
      if (stdoutBuffer.length > 0) {
        const remaining = stdoutBuffer;
        stdoutBuffer = '';
        for (const line of remaining.split('\n')) {
          handleStdoutLine(line);
        }
      }
      if (stderrBuffer.length > 0) {
        const remaining = stderrBuffer;
        stderrBuffer = '';
        for (const rawLine of remaining.split('\n')) {
          const line = rawLine.replace(/\r$/, '');
          if (line.trim().length > 0) {
            stderrLines.push(line);
          }
        }
      }
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      flushBuffers();
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      killProcessTree(child);
      resolve({
        completed,
        timedOut,
        unexpectedExit,
        exitCode,
        signal,
        error,
        initLatencyMs,
        toolsListLatencyMs,
        protocolVersion,
        serverInfo,
        tools,
        stdoutPollution,
        stderrLines,
      });
    };

    const sendMessage = (payload) => {
      if (settled || child.stdin.destroyed || !child.stdin.writable) return;
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch (err) {
        error = `Failed to write to server stdin: ${err.message}`;
        finish();
      }
    };

    const handleStdoutLine = (rawLine) => {
      const line = rawLine.replace(/\r$/, '');
      if (line.trim() === '') return;

      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        stdoutPollution.push(line);
        return;
      }

      if (!isJsonRpcMessage(parsed)) {
        stdoutPollution.push(line);
        return;
      }

      if (parsed.id === 1 && phase === 'initialize') {
        initLatencyMs = Math.max(0, Math.round(performance.now() - initStart));
        if (parsed.error) {
          error = `initialize returned JSON-RPC error (${parsed.error.code ?? 'unknown'}): ${parsed.error.message ?? 'Unknown error'}`;
          finish();
          return;
        }
        const result = parsed.result && typeof parsed.result === 'object' ? parsed.result : {};
        protocolVersion = result.protocolVersion ?? null;
        serverInfo = result.serverInfo ?? null;

        sendMessage({
          jsonrpc: '2.0',
          method: 'notifications/initialized',
        });

        phase = 'tools/list';
        toolsStart = performance.now();
        sendMessage({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
          params: {},
        });
        return;
      }

      if (parsed.id === 2 && phase === 'tools/list') {
        toolsListLatencyMs = Math.max(0, Math.round(performance.now() - toolsStart));
        if (parsed.error) {
          error = `tools/list returned JSON-RPC error (${parsed.error.code ?? 'unknown'}): ${parsed.error.message ?? 'Unknown error'}`;
          finish();
          return;
        }
        const result = parsed.result && typeof parsed.result === 'object' ? parsed.result : {};
        tools = Array.isArray(result.tools) ? result.tools : [];
        completed = true;
        finish();
      }
    };

    const MAX_BUFFER_BYTES = 2 * 1024 * 1024;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (stdoutBuffer.length + chunk.length > MAX_BUFFER_BYTES) {
        error = 'stdout exceeded 2 MiB buffer limit';
        finish();
        return;
      }
      stdoutBuffer += chunk;
      let newlineIdx;
      while ((newlineIdx = stdoutBuffer.indexOf('\n')) !== -1) {
        const line = stdoutBuffer.slice(0, newlineIdx);
        stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
        handleStdoutLine(line);
        if (settled) break;
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderrBuffer.length + chunk.length > MAX_BUFFER_BYTES) {
        stderrBuffer = stderrBuffer.slice(-65536);
        return;
      }
      stderrBuffer += chunk;
      let newlineIdx;
      while ((newlineIdx = stderrBuffer.indexOf('\n')) !== -1) {
        const line = stderrBuffer.slice(0, newlineIdx).replace(/\r$/, '');
        stderrBuffer = stderrBuffer.slice(newlineIdx + 1);
        if (line.trim().length > 0) {
          stderrLines.push(line);
        }
      }
    });

    child.on('error', (err) => {
      error = `Failed to spawn command "${command}": ${err.message}`;
      finish();
    });

    child.on('close', (code, sig) => {
      exitCode = code;
      signal = sig;
      if (!settled && !completed) {
        unexpectedExit = true;
        if (!error) {
          const detail = code !== null ? `exit code ${code}` : `signal ${sig}`;
          error = `Server exited unexpectedly before completing ${phase} (${detail})`;
        }
        finish();
      }
    });

    initStart = performance.now();
    sendMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: {
          name: 'mcp-doctor',
          version: '0.1.0',
        },
      },
    });
  });
}
