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

function findCompositionKeywords(schema, path = '$', visited = new WeakSet(), matches = []) {
  if (!schema || typeof schema !== 'object') return matches;
  if (visited.has(schema)) return matches;
  visited.add(schema);

  if (Array.isArray(schema)) {
    schema.forEach((item, idx) => {
      findCompositionKeywords(item, `${path}[${idx}]`, visited, matches);
    });
    return matches;
  }

  for (const keyword of ['oneOf', 'anyOf', 'allOf']) {
    if (Object.hasOwn(schema, keyword)) {
      matches.push(`${path}.${keyword}`);
    }
  }

  for (const [key, value] of Object.entries(schema)) {
    if (key === 'oneOf' || key === 'anyOf' || key === 'allOf') {
      findCompositionKeywords(value, `${path}.${key}`, visited, matches);
    } else if (value && typeof value === 'object') {
      findCompositionKeywords(value, `${path}.${key}`, visited, matches);
    }
  }

  return matches;
}

function findMissingPropertyDescriptions(schema, prefix = '', visited = new WeakSet(), missing = []) {
  if (!schema || typeof schema !== 'object') return missing;
  if (visited.has(schema)) return missing;
  visited.add(schema);

  if (schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)) {
    for (const [propName, propSchema] of Object.entries(schema.properties)) {
      const propPath = prefix ? `${prefix}.${propName}` : propName;
      if (propSchema && typeof propSchema === 'object' && !Array.isArray(propSchema)) {
        if (typeof propSchema.description !== 'string' || propSchema.description.trim() === '') {
          missing.push(propPath);
        }
        findMissingPropertyDescriptions(propSchema, propPath, visited, missing);
      }
    }
  }

  if (schema.items && typeof schema.items === 'object') {
    findMissingPropertyDescriptions(schema.items, prefix ? `${prefix}[]` : '[]', visited, missing);
  }

  return missing;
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

    if (inputSchema && typeof inputSchema === 'object') {
      const compositionHits = findCompositionKeywords(inputSchema);
      if (compositionHits.length > 0) {
        findings.push({
          ruleId: 'MCP004',
          severity: 'warn',
          tool: toolName,
          message: `Tool inputSchema uses composition keyword(s) (${compositionHits.join(', ')}), which strict tool-calling APIs often reject or degrade`,
        });
      }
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
    const missingProps =
      inputSchema && typeof inputSchema === 'object' ? findMissingPropertyDescriptions(inputSchema) : [];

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
