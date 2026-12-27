export const RULES = {
  MCP001: {
    id: 'MCP001',
    name: 'StdoutJsonRpcPollution',
    severity: 'error',
    shortDescription: 'Non-JSON-RPC output detected on stdout',
  },
  MCP002: {
    id: 'MCP002',
    name: 'ProbeTimeoutOrExit',
    severity: 'error',
    shortDescription: 'Server timed out, errored, or exited unexpectedly during initialize or tools/list',
  },
  MCP003: {
    id: 'MCP003',
    name: 'RootSchemaDialectKeyword',
    severity: 'error',
    shortDescription: 'Root $schema property in tool inputSchema is rejected by strict model validators',
  },
  MCP004: {
    id: 'MCP004',
    name: 'SchemaCompositionKeyword',
    severity: 'warn',
    shortDescription: 'oneOf/anyOf/allOf in inputSchema may be rejected or degraded by tool-calling APIs',
  },
  MCP005: {
    id: 'MCP005',
    name: 'MissingObjectInputSchema',
    severity: 'error',
    shortDescription: 'Tool inputSchema must have type === "object"',
  },
  MCP006: {
    id: 'MCP006',
    name: 'MissingDescription',
    severity: 'warn',
    shortDescription: 'Tool or inputSchema property is missing a description',
  },
  MCP007: {
    id: 'MCP007',
    name: 'DuplicateToolName',
    severity: 'error',
    shortDescription: 'Duplicate tool name detected in tools/list output',
  },
  MCP008: {
    id: 'MCP008',
    name: 'TokenBudgetExceeded',
    severity: 'warn',
    shortDescription: 'Estimated tool definition token footprint exceeds maxTokens budget',
  },
};

function formatCompositionPath(segments) {
  let out = '$';
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    out += typeof seg === 'number' ? `[${seg}]` : `.${seg}`;
  }
  return out;
}

function analyzeInputSchema(schema) {
  const compositionHits = [];
  const missingProps = [];
  if (!schema || typeof schema !== 'object') {
    return { compositionHits, missingProps };
  }

  const visited = new WeakSet();
  const pathStack = [];

  function walk(node, propPrefix, inProps) {
    if (!node || typeof node !== 'object') return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const item = node[i];
        if (item && typeof item === 'object') {
          pathStack.push(i);
          walk(item, propPrefix, false);
          pathStack.pop();
        }
      }
      return;
    }

    // Check composition keywords without allocating an array per node
    if (Object.hasOwn(node, 'oneOf')) {
      pathStack.push('oneOf');
      compositionHits.push(formatCompositionPath(pathStack));
      pathStack.pop();
    }
    if (Object.hasOwn(node, 'anyOf')) {
      pathStack.push('anyOf');
      compositionHits.push(formatCompositionPath(pathStack));
      pathStack.pop();
    }
    if (Object.hasOwn(node, 'allOf')) {
      pathStack.push('allOf');
      compositionHits.push(formatCompositionPath(pathStack));
      pathStack.pop();
    }

    for (const key in node) {
      if (!Object.hasOwn(node, key)) continue;
      const value = node[key];
      if (!value || typeof value !== 'object') continue;

      if (key === 'properties' && !Array.isArray(value)) {
        pathStack.push('properties');
        if (!visited.has(value)) {
          visited.add(value);
          // Check composition keywords on properties object itself if any
          if (Object.hasOwn(value, 'oneOf')) {
            pathStack.push('oneOf');
            compositionHits.push(formatCompositionPath(pathStack));
            pathStack.pop();
          }
          if (Object.hasOwn(value, 'anyOf')) {
            pathStack.push('anyOf');
            compositionHits.push(formatCompositionPath(pathStack));
            pathStack.pop();
          }
          if (Object.hasOwn(value, 'allOf')) {
            pathStack.push('allOf');
            compositionHits.push(formatCompositionPath(pathStack));
            pathStack.pop();
          }
          for (const propName in value) {
            if (!Object.hasOwn(value, propName)) continue;
            const propSchema = value[propName];
            if (!propSchema || typeof propSchema !== 'object') continue;
            const propPath = propPrefix ? `${propPrefix}.${propName}` : propName;
            if (!Array.isArray(propSchema)) {
              if (typeof propSchema.description !== 'string' || propSchema.description.trim() === '') {
                missingProps.push(propPath);
              }
            }
            pathStack.push(propName);
            walk(propSchema, propPath, true);
            pathStack.pop();
          }
        }
        pathStack.pop();
      } else if (key === 'items') {
        pathStack.push('items');
        walk(value, propPrefix ? `${propPrefix}[]` : '[]', inProps);
        pathStack.pop();
      } else {
        pathStack.push(key);
        walk(value, propPrefix, false);
        pathStack.pop();
      }
    }
  }

  walk(schema, '', true);
  return { compositionHits, missingProps };
}

export function auditProbeResult(probeResult, options = {}) {
  const maxTokens = options.maxTokens ?? 4000;
  const findings = [];

  const pollution = Array.isArray(probeResult?.stdoutPollution) ? probeResult.stdoutPollution : [];
  if (pollution.length > 0) {
    const preview = pollution
      .slice(0, 3)
      .map((line) => JSON.stringify(line))
      .join(', ');
    const suffix = pollution.length > 3 ? ` (+${pollution.length - 3} more)` : '';
    findings.push({
      ruleId: 'MCP001',
      severity: 'error',
      tool: null,
      message: `Stdout polluted with ${pollution.length} non-JSON-RPC line(s): ${preview}${suffix}`,
    });
  }

  const hasProbeFailure =
    Boolean(probeResult?.timedOut) ||
    Boolean(probeResult?.error) ||
    Boolean(probeResult?.unexpectedExit) ||
    probeResult?.completed === false;

  if (hasProbeFailure) {
    const parts = [];
    if (probeResult?.error) {
      parts.push(probeResult.error);
    } else if (probeResult?.timedOut) {
      parts.push('MCP probe timed out');
    } else if (probeResult?.exitCode !== null && probeResult?.exitCode !== undefined && probeResult.exitCode !== 0) {
      parts.push(`Server exited with non-zero code ${probeResult.exitCode}`);
    } else {
      parts.push('Server did not complete initialize and tools/list handshake');
    }
    if (Array.isArray(probeResult?.stderrLines) && probeResult.stderrLines.length > 0) {
      parts.push(`stderr: ${probeResult.stderrLines.slice(0, 3).join(' | ')}`);
    }
    findings.push({
      ruleId: 'MCP002',
      severity: 'error',
      tool: null,
      message: parts.join(' — '),
    });
  }

  const tools = Array.isArray(probeResult?.tools) ? probeResult.tools : [];
  const seenNames = new Set();
  let totalTokens = 0;

  for (const tool of tools) {
    const toolName = typeof tool?.name === 'string' && tool.name.length > 0 ? tool.name : null;
    totalTokens += Math.ceil(JSON.stringify(tool).length / 4);

    if (toolName) {
      if (seenNames.has(toolName)) {
        findings.push({
          ruleId: 'MCP007',
          severity: 'error',
          tool: toolName,
          message: `Duplicate tool name "${toolName}"`,
        });
      } else {
        seenNames.add(toolName);
      }
    }

    const inputSchema = tool?.inputSchema;

    if (inputSchema && typeof inputSchema === 'object' && Object.hasOwn(inputSchema, '$schema')) {
      findings.push({
        ruleId: 'MCP003',
        severity: 'error',
        tool: toolName,
        message: 'Tool inputSchema contains root "$schema" keyword, which strict OpenAI/xAI/Claude validators reject',
      });
    }

    const { compositionHits, missingProps } =
      inputSchema && typeof inputSchema === 'object'
        ? analyzeInputSchema(inputSchema)
        : { compositionHits: [], missingProps: [] };

    if (compositionHits.length > 0) {
      findings.push({
        ruleId: 'MCP004',
        severity: 'warn',
        tool: toolName,
        message: `Tool inputSchema uses composition keyword(s) (${compositionHits.join(', ')}), which strict tool-calling APIs often reject or degrade`,
      });
    }

    if (!inputSchema || typeof inputSchema !== 'object' || Array.isArray(inputSchema) || inputSchema.type !== 'object') {
      const actualType = inputSchema && typeof inputSchema === 'object' ? JSON.stringify(inputSchema.type) : typeof inputSchema;
      findings.push({
        ruleId: 'MCP005',
        severity: 'error',
        tool: toolName,
        message: `Tool inputSchema must declare type === "object" (found ${actualType})`,
      });
    }

    const missingToolDesc = typeof tool?.description !== 'string' || tool.description.trim() === '';

    if (missingToolDesc || missingProps.length > 0) {
      const details = [];
      if (missingToolDesc) {
        details.push('missing tool description');
      }
      if (missingProps.length > 0) {
        details.push(`missing description on property/properties: ${missingProps.join(', ')}`);
      }
      findings.push({
        ruleId: 'MCP006',
        severity: 'warn',
        tool: toolName,
        message: details.join('; '),
      });
    }
  }

  if (totalTokens > maxTokens) {
    findings.push({
      ruleId: 'MCP008',
      severity: 'warn',
      tool: null,
      message: `Estimated tool schema tokens (${totalTokens}) exceed maxTokens budget (${maxTokens})`,
    });
  }

  const errors = findings.filter((f) => f.severity === 'error').length;
  const warnings = findings.filter((f) => f.severity === 'warn').length;

  return {
    ok: errors === 0,
    summary: {
      toolsCount: tools.length,
      totalTokens,
      errors,
      warnings,
      initLatencyMs: probeResult?.initLatencyMs ?? null,
      toolsListLatencyMs: probeResult?.toolsListLatencyMs ?? null,
    },
    findings,
  };
}
