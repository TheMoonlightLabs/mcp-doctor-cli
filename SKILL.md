---
name: mcp-doctor
description: Audit stdio MCP servers for stdout JSON-RPC pollution, cold timeouts, strict schema rejections ($schema/oneOf), vague descriptions, and token bloat (with SARIF v2.1.0 CI output).
---

# mcp-doctor

Zero-dependency Node.js 22 CLI to probe and lint stdio MCP servers before shipping.

## Quick Run

```bash
npx mcp-doctor --cmd "node server.js" --format json
npx mcp-doctor --cmd "node server.js" --format sarif > mcp-doctor.sarif
```

## Rules
- `MCP001` (error): Stdout JSON-RPC pollution (non-JSON lines on stdout)
- `MCP002` (error): Cold-start or `tools/list` timeout / non-zero exit
- `MCP003` (error): Root `$schema` in `inputSchema` (rejected by strict OpenAI/xAI/Claude validators)
- `MCP004` (warn): `oneOf`/`anyOf`/`allOf` combinators in `inputSchema`
- `MCP005` (error): Missing `inputSchema.type === "object"`
- `MCP006` (warn): Missing tool or property `description`
- `MCP007` (error): Duplicate tool names
- `MCP008` (warn): `tools/list` token budget exceeded
