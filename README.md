# Claude CLI Proxy

A local HTTP server that wraps `claude -p` as a standard **Anthropic Messages API** endpoint. Use your Claude Max subscription ($200/mo, unlimited tokens) from any tool that speaks the Anthropic API: OpenClaw, Roo Code, Cursor, custom agents, etc.

**v2.0** adds an MCP loopback bridge so Claude can call tools (exec, file ops, web fetch) natively through the CLI, with zero API credits.

```
Your app              Claude CLI Proxy               Claude CLI            Anthropic
POST /v1/messages  ──────────────────────────►  claude -p "<prompt>"  ──────► api.anthropic.com
                   ◄──────────────────────────  stream-json output    ◄──────  (via OAuth)
Anthropic API fmt  stream-json -> SSE/JSON       + MCP tool calls
```

## What's New in v2.0

- **MCP Tool Bridge**: Per-request loopback MCP server lets Claude call tools natively. No prompt injection, no format hacks.
- **Builtin tools**: `exec`, `read_file`, `write_file`, `edit_file`, `web_fetch` work out of the box.
- **Dual mode**: Direct API mode (OAuth token refresh) with automatic CLI fallback.
- **Windows support**: cmd.exe/PowerShell shell selection, path normalization, `windowsHide` on all spawns.
- **Tool result streaming**: Tool calls and results surface in SSE streams as descriptive text deltas.
- **Graceful lifecycle**: Safety timeouts on MCP bridges, global bridge tracking, clean shutdown.

## Quick Start

### Prerequisites

1. **Node.js 18+**
2. **Claude CLI** installed and authenticated:
   ```bash
   npm install -g @anthropic-ai/claude-code
   claude auth login
   claude -p "hello" --output-format json   # verify it works
   ```

### Run

```bash
git clone https://github.com/pieron-ai/claude-cli-proxy.git
cd claude-cli-proxy
node server.js          # starts on localhost:8082

# Or with custom settings:
PORT=8070 FORCE_CLI=1 MCP_TOOLS=1 node server.js
```

### Verify

```bash
# Health check
curl http://localhost:8082/health

# Simple request
curl -s http://localhost:8082/v1/messages \
  -H "Content-Type: application/json" \
  -H "x-api-key: any-value" \
  -d '{
    "model": "claude-sonnet-4-6",
    "messages": [{"role": "user", "content": "Say hi!"}],
    "stream": false
  }'

# With tools (MCP bridge auto-activates)
curl -s http://localhost:8082/v1/messages \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude-sonnet-4-6",
    "messages": [{"role": "user", "content": "List files in the current directory"}],
    "tools": [{"name": "exec", "description": "Run a command", "input_schema": {"type": "object", "properties": {"command": {"type": "string"}}, "required": ["command"]}}],
    "stream": false
  }'
```

## How the MCP Bridge Works

When a request includes `tools`, the proxy:

1. Starts a per-request MCP HTTP server on `127.0.0.1` (random port)
2. Writes a temp `mcp.json` config pointing Claude CLI at that server
3. Spawns `claude -p --mcp-config /tmp/hermes-mcp-XXXXX/mcp.json`
4. Claude CLI discovers and calls tools natively via MCP protocol
5. Tool executors run locally (shell commands, file I/O, HTTP fetches)
6. Bridge is cleaned up when the request completes

No tool schema injection into prompts. Claude Code already knows how to call MCP tools.

### Builtin Tools

| Tool | Description |
|---|---|
| `exec` | Run shell commands (30s default, 5min max timeout) |
| `read_file` | Read file contents with optional offset/limit |
| `write_file` | Create or overwrite files |
| `edit_file` | Find-and-replace in files (fails on ambiguous matches) |
| `web_fetch` | HTTP(S) GET with redirect following (100KB limit) |

Clients can pass their own tool definitions. Matching builtins use the client's schema but the local executor. Non-matching tools are accepted but return "not implemented" errors.

## API Reference

### `GET /health`

Returns proxy status, mode (direct/cli), MCP bridge state, and Claude CLI version.

### `POST /v1/messages`

Standard Anthropic Messages API. Supports:
- Streaming (`"stream": true`) and non-streaming
- System prompts (top-level `system` field or `system` role in messages)
- Multi-turn conversations (flattened to Human/Assistant format for CLI)
- Tool use via MCP bridge (when `tools` array is present and `MCP_TOOLS=1`)
- Model selection via `model` field

### `GET /v1/models`

Returns a stub list of supported Claude models for client auto-discovery.

## Execution Modes

### CLI Mode (default, recommended)

Uses `claude -p` subprocess. Requests use your Max subscription. Zero API credits.

```bash
FORCE_CLI=1 node server.js
```

### Direct Mode

Uses OAuth token to call `api.anthropic.com` directly. Supports native tool_use blocks. Falls back to CLI if token refresh fails.

```bash
node server.js   # auto-detects OAuth credentials
```

### Mode Priority

1. If `FORCE_CLI=1`: always CLI mode
2. If OAuth credentials found and valid: direct mode (auto-refreshes tokens)
3. Fallback: CLI mode

## Configuration

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8082` | Listen port |
| `HOST` | `127.0.0.1` | Bind address (localhost only by default) |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `REQUEST_TIMEOUT_MS` | `120000` | Per-request timeout (ms) |
| `FORCE_CLI` | `0` | Set to `1` to disable direct API mode |
| `MCP_TOOLS` | `1` | Set to `0` to disable MCP tool bridge |
| `CLAUDE_BIN` | auto-detect | Full path to `claude` binary |
| `CLAUDE_ALLOW_TOOLS` | `1` | Set to `0` to disable CLI built-in tools |
| `CLAUDE_CONFIG_DIR` | (default) | Override Claude CLI config/credentials directory |
| `HERMES_CWD` | `$HOME` | Working directory for `exec` tool |
| `HERMES_SHELL` | (auto) | Set to `powershell` on Windows to use PowerShell |

## Running as a systemd Service

```bash
sudo cp claude-cli-proxy.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now claude-cli-proxy
journalctl -u claude-cli-proxy -f
```

The included service file sets `FORCE_CLI=1`, `MCP_TOOLS=1`, binds to localhost, and runs as your user.

## Testing

```bash
# Unit tests only (no server required):
node test/run-tests.js --unit

# Integration tests (requires running server + authenticated Claude CLI):
node server.js &
node test/run-tests.js --integration

# All tests:
node test/run-tests.js
```

## Architecture

```
server.js                 HTTP server, routing, request dispatch
lib/
  claude.js               Binary discovery, arg building, subprocess management
  translate.js            Request/response format translation (API <-> CLI)
  oauth-proxy.js          OAuth token management and direct API forwarding
  mcp-bridge.js           Per-request MCP loopback HTTP server (JSON-RPC 2.0)
  mcp-config.js           Temp MCP config file management
  tool-executors.js       Local tool implementations (exec, file ops, web)
test/
  run-tests.js            Unit + integration test suite
claude-cli-proxy.service  systemd service unit
```

### Request Flow (CLI + Tools)

```
POST /v1/messages (with tools)
  |
  +-> mergeTools()           Combine request tools with builtins
  +-> createMcpBridge()      Start MCP server on 127.0.0.1:random
  +-> writeMcpConfig()       Write temp mcp.json with port + auth token
  +-> claude -p              --mcp-config /tmp/.../mcp.json
  |     |                    --allowedTools mcp__hermes__*
  |     +-> MCP tools/list   Claude discovers available tools
  |     +-> MCP tools/call   Claude calls tools, executor runs locally
  |     +-> ... (loop)       Claude may call multiple tools
  |     +-> final response   Text result returned
  +-> cleanup                Remove temp config, close MCP server
```

## Security

- Listens on `127.0.0.1` only (not network-accessible by default)
- The `x-api-key` / `Authorization` header is accepted but not validated (no auth on proxy itself)
- MCP bridge uses per-request random bearer tokens on loopback
- Do not expose this proxy to untrusted networks
- The systemd service uses `PrivateTmp=true` and `NoNewPrivileges=true`
- `exec` tool output is capped at 50KB, `web_fetch` at 100KB

## Known Limitations

- **Subprocess latency**: Each request spawns a new `claude` process. 1-3s cold start before first token.
- **`max_tokens` not enforced**: Claude CLI doesn't expose a `--max-tokens` flag. The field is accepted but ignored.
- **Rate limits**: Max plan has token-based rate limits for human-paced usage. High-frequency automation may hit 429s.
- **Tool results in streams**: Tool calls/results appear as `[Calling tool: ...]` / `[Tool result: ...]` text deltas, not native `tool_use` blocks (limitation of CLI mode).

## License

MIT
