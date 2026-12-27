# mcp-doctor

Zero-dependency Node.js 22 CLI linter and runtime probe for Model Context Protocol (MCP) stdio servers.

`mcp-doctor` spawns your MCP server over `stdio`, runs the real `initialize` → `notifications/initialized` → `tools/list` handshake, detects stdout JSON-RPC corruption, measures cold-start and listing latency, validates tool schemas against strict LLM tool-calling constraints (OpenAI, Anthropic, xAI), and outputs text, JSON, or SARIF v2.1.0 for CI.

## Quick Start

```bash
npx mcp-doctor --cmd "node ./server.mjs"
```

### Options

| Flag | Default | Description |
| --- | --- | --- |
| `--cmd "<command>"` | — | Command to spawn the MCP stdio server |
| `--timeout <ms>` | `5000` | Probe timeout in milliseconds |
| `--max-tokens <n>` | `4000` | Estimated token budget for `tools/list` output |
| `--format <fmt>` | `text` | Output format: `text`, `json`, or `sarif` |
| `--fail-on <level>` | `error` | Exit code `1` threshold: `error`, `warn`, or `none` |
| `-h, --help` | — | Show CLI help |
| `-v, --version` | — | Show version |

## Rules

| Rule ID | Severity | Description |
| --- | --- | --- |
| `MCP001` | `error` | Stdout JSON-RPC pollution (non-JSON or non-JSON-RPC lines printed to `stdout`) |
| `MCP002` | `error` | Cold-start or `tools/list` timeout, JSON-RPC error, or unexpected non-zero exit |
| `MCP003` | `error` | Root `$schema` keyword in tool `inputSchema` (rejected by strict OpenAI/xAI/Claude validators) |
| `MCP004` | `warn` | `oneOf`, `anyOf`, or `allOf` in `inputSchema` (often rejected or degraded by strict tool-calling APIs) |
| `MCP005` | `error` | Missing `inputSchema.type === "object"` |
| `MCP006` | `warn` | Missing tool description or input property description |
| `MCP007` | `error` | Duplicate tool names in `tools/list` |
| `MCP008` | `warn` | Total estimated tool schema tokens (`Math.ceil(JSON.stringify(tool).length / 4)`) exceeds `--max-tokens` |

## GitHub Actions (SARIF)

```yaml
name: MCP Doctor

on: [push, pull_request]

jobs:
  audit-mcp:
    runs-on: ubuntu-latest
    permissions:
      security-events: write
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: Run mcp-doctor
        run: npx mcp-doctor --cmd "node ./dist/server.js" --format sarif --fail-on none > mcp-doctor.sarif
      - name: Upload SARIF to GitHub Security
        uses: github/codeql-action/upload-sarif@v3
        with:
          sarif_file: mcp-doctor.sarif
```
