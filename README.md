# Claude CLI Proxy

A local HTTP server that translates **Anthropic Messages API** requests into `claude -p` subprocess calls. Lets you use your Claude Max subscription ($200/mo) via any tool that speaks the Anthropic API — including OpenClaw, Roo Code, Cursor, etc.

```
Your app          Claude CLI Proxy           Claude CLI            Anthropic
POST /v1/messages  ──────────────────────►  claude -p "<prompt>"  ──────► api.anthropic.com
                   ◄──────────────────────  stream-json output    ◄──────  (via OAuth)
Anthropic API fmt  stream-json → SSE/JSON   Anthropic API fmt
```

---

## Quick Start

### Prerequisites

1. **Node.js 18+** — the proxy uses ES modules and `crypto.randomUUID()`
2. **Claude CLI** — installed and authenticated:
   ```bash
   npm install -g @anthropic-ai/claude-code
   claude auth login           # Opens browser for OAuth
   claude -p "hello" --output-format json   # Verify it works
   ```

### Run the proxy

```bash
cd ~/clawd/scripts/claude-cli-proxy
node server.js          # Starts on localhost:8082

# Or with custom settings:
PORT=8082 LOG_LEVEL=debug node server.js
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
    "model": "claude-haiku-3-5",
    "messages": [{"role": "user", "content": "Say hi!"}],
    "stream": false
  }'
```

---

## API Reference

### `GET /health`

Returns proxy status and Claude CLI version.

**Response 200 (OK):**
```json
{
  "status": "ok",
  "proxy": "claude-cli-proxy",
  "version": "1.0.0",
  "claude_version": "2.1.47 (Claude Code)",
  "timestamp": "2026-02-19T15:00:00.000Z"
}
```

**Response 503 (CLI not found):**
```json
{
  "status": "degraded",
  "error": "claude_cli_not_found",
  "install_hint": "npm install -g @anthropic-ai/claude-code && claude auth login"
}
```

---

### `POST /v1/messages`

Anthropic Messages API — compatible with any standard client.

**Request:**
```json
{
  "model": "claude-opus-4-6",
  "messages": [
    {"role": "user", "content": "What is the capital of France?"}
  ],
  "system": "You are a helpful geography expert.",
  "max_tokens": 1024,
  "stream": false
}
```

**Response (non-streaming):**
```json
{
  "id": "msg_abc123",
  "type": "message",
  "role": "assistant",
  "content": [{"type": "text", "text": "The capital of France is Paris."}],
  "model": "claude-opus-4-6",
  "stop_reason": "end_turn",
  "stop_sequence": null,
  "usage": {"input_tokens": 25, "output_tokens": 8}
}
```

**Response (streaming `"stream": true`):** Server-Sent Events in Anthropic format:
```
event: message_start
data: {"type":"message_start","message":{"id":"msg_...","role":"assistant",...}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"The capital"}}

...more deltas...

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":8}}

event: message_stop
data: {"type":"message_stop"}
```

---

### `GET /v1/models`

Returns a list of supported Claude models (stub list for client compatibility).

---

## Configuration

All settings via environment variables:

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8082` | Listen port |
| `HOST` | `127.0.0.1` | Bind address (localhost only by default) |
| `LOG_LEVEL` | `info` | `debug` \| `info` \| `warn` \| `error` |
| `REQUEST_TIMEOUT_MS` | `120000` | Per-request timeout in ms |
| `CLAUDE_BIN` | auto-detect | Full path to `claude` binary |
| `SUPPRESS_TOOL_TEXT` | `0` | Set to `1` to hide `[Calling tool: ...]` and `[Tool result: ...]` text from streamed responses. Tool calls still execute normally. |

---

## Local request metrics

With Node 22.13+ (built-in SQLite), start the proxy on loopback with a dedicated file.
Without `METRICS_DB` there is no collection, no new endpoint and no change to the Node minimum.

```sh
umask 077
mkdir -p "$HOME/.proxy-stats"
export METRICS_DB="$HOME/.proxy-stats/metrics.db"
export METRICS_PASSWORD="$(openssl rand -hex 24)"
HOST=127.0.0.1 node server.js
```

Send normal messages, stop the proxy if needed to change settings, and query it while running
from a shell with the same password. Use HTTP Basic username `metrics`. Keep this process local,
with no public forwarding or reverse proxy.

```sh
curl -u "metrics:$METRICS_PASSWORD" http://127.0.0.1:8082/metrics
curl -u "metrics:$METRICS_PASSWORD" 'http://127.0.0.1:8082/metrics?bucket=day'
```

Rows group the last 50,000 completed requests by UTC hour (or day) and requested model.
Unrecognized labels are grouped as `other`. Latency includes streaming to completion.
HTTP errors, observed stream failures and disconnects (499) count towards `error_rate` (0–1).
Only reported input/output counts are summed. Missing values remain null when nobody reported
that field. `measured_requests` counts calls with both values. No cache adjustments, billing
estimates, prompt text, responses or credentials are stored in the metrics database.
Writes are best effort. The proxy keeps serving if the file is locked.

### Optional dashboard

For an interactive view, run a separate local FlashBoard 0.8.1 service with read access to the
same absolute SQLite path. Configure `PUBLIC_APP_URL=http://127.0.0.1:4170` and
`EMBED_PARENT_ORIGINS=["http://127.0.0.1:8082"]` on that service. After the first metrics
startup, stop the proxy. In a trusted setup shell, supply the service admin token only to the
one-time provisioning command. Keep the generated file outside the checkout.

```sh
export METRICS_ORIGIN=http://127.0.0.1:4170
ADMIN_TOKEN="$SETUP_TOKEN" node examples/usage-dashboard.js "$HOME/.proxy-stats/viewer.env"
unset SETUP_TOKEN ADMIN_TOKEN
node --env-file="$HOME/.proxy-stats/viewer.env" server.js
```

Visit `http://127.0.0.1:8082/dashboard` directly and use the metrics login. Each page load requests
a five-minute read-only session. The setup creates a one-hour issuer scoped to embed creation on
this connection. Replace `METRICS_ISSUER` with a fresh scoped credential and restart to renew.
If the service is offline or the grant expires, the dashboard returns 503. JSON metrics and
messages stay local. To remove the integration, omit the env file and revoke the grant.

Run `node --test test/metrics.test.js` on Node 22.13+ for the collection and access checks.

## OpenClaw Integration

Point OpenClaw's Anthropic provider at the proxy:

```json
// ~/.openclaw/openclaw.json — edit the anthropic provider entry:
{
  "providers": {
    "anthropic-via-cli": {
      "type": "anthropic",
      "baseUrl": "http://127.0.0.1:8082",
      "apiKey": "local-proxy-no-auth-needed"
    }
  }
}
```

**⚠ Ask Jack before modifying OpenClaw config.** This is documented as a reference only.

---

## Running as a systemd Service

```bash
# Copy service file
sudo cp claude-cli-proxy.service /etc/systemd/system/

# Enable and start
sudo systemctl daemon-reload
sudo systemctl enable claude-cli-proxy
sudo systemctl start claude-cli-proxy

# Check status / logs
sudo systemctl status claude-cli-proxy
journalctl -u claude-cli-proxy -f
```

**Optional env overrides file** (loaded by service if exists):
```bash
# /home/cb/.config/claude-cli-proxy/env
LOG_LEVEL=debug
CLAUDE_BIN=/home/cb/.local/bin/claude
```

---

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

---

## Limitations & Known Issues

### ⚠ Tool Use (Function Calling)

**Partial support.** The Anthropic Messages API supports passing `tools` (custom function definitions) and expects `tool_use` content blocks in responses. The Claude CLI doesn't accept custom tool definitions — its `--allowedTools` flag controls access to **built-in** tools (Bash, Edit, Read, etc.), not custom API tools.

**Current behavior:**
- If `tools` are in the request, a warning is logged
- The request proceeds as a plain text prompt (tools are stripped)
- The response will be text, not `tool_use` blocks
- Clients that depend on structured tool calls will not work correctly

**Suppressing tool output text:** By default, when Claude uses its built-in tools (Bash, Read, Edit, etc.), the proxy injects `[Calling tool: ToolName({...})]` and `[Tool result: ...]` text into the response stream. This is useful for debugging but noisy for end-user-facing integrations (e.g. chat bots). Set `SUPPRESS_TOOL_TEXT=1` to suppress this text while keeping tool execution working normally.

**Workaround options (not yet implemented):**
1. **Prompt-inject tool schema**: Insert tool definitions into the system prompt + instruct the model to respond with JSON. Unreliable.
2. **Use Anthropic Agent SDK**: The Python/TS SDK may support OAuth auth for programmatic tool calls. Worth investigating.
3. **Keep tool use on direct API key**: Route tool-heavy requests to the Anthropic API directly, use this proxy only for plain text requests.

### ⚠ `max_tokens` Not Enforced

The Claude CLI doesn't expose a `--max-tokens` flag. The `max_tokens` field in requests is silently ignored. The model will respond at its natural length (constrained by its internal limits and the Max plan).

### ⚠ Subprocess Latency

Each request spawns a new `claude` process. Cold-start latency is typically **1–3 seconds** before the first token. This is inherent to the subprocess approach. High-frequency request workloads will be significantly slower than the direct API.

### ⚠ Rate Limits

The Claude Max plan has **token-based rate limits** designed for human-paced coding sessions. Automated pipelines sending many requests per minute may hit rate limits. The proxy returns HTTP 429 on rate limit errors.

### ✅ Multi-Turn Conversations

Supported via conversation history injection: the full `messages` array is flattened into a `Human:/Assistant:` formatted prompt. The CLI sees the full context on each call. Session resumption (`--resume`) is not used — each call is stateless.

### ✅ System Prompts

Fully supported via `--system-prompt` flag. The system prompt from the API request replaces Claude Code's default system prompt.

### ✅ Model Selection

Supported via `--model` flag. Pass full model names (`claude-opus-4-6`) or short aliases (`opus`, `sonnet`, `haiku`).

---

## Architecture

```
server.js               — HTTP server, routing, request handling
lib/
  claude.js             — Binary discovery, arg building, subprocess management
  translate.js          — Request/response translation between API formats
  StreamTranslator      — Stateful converter: CLI stream-json → Anthropic SSE events
test/
  run-tests.js          — Unit + integration test suite
claude-cli-proxy.service — systemd service unit
README.md               — This file
```

### Message Format Translation

```
Anthropic API request body:
{
  model: "claude-haiku-3-5",
  system: "You are helpful.",
  messages: [
    { role: "user", content: "Hello" }
  ],
  stream: true
}

↓ translateRequest()

CLI invocation:
claude -p
  --output-format stream-json
  --include-partial-messages
  --system-prompt "You are helpful."
  --model claude-haiku-3-5
  --no-session-persistence
< stdin: "Hello"

↓ StreamTranslator processes NDJSON output

SSE stream → client
```

---

## Security

- Listens on `127.0.0.1` only (not accessible from network by default)
- The `x-api-key` / `Authorization` header is accepted but ignored (no auth on the proxy itself)
- Do not expose this proxy to an untrusted network — it would allow anyone to use your Claude subscription
- The systemd service uses `PrivateTmp=true` and `NoNewPrivileges=true`

---

## References

- [Claude Code `-p` mode docs](https://docs.claude.ai/en/docs/claude-code/cli-reference)
- [Roo Code Claude Code Provider](https://docs.roocode.com/providers/claude-code) — the gold standard for this approach
- [Anthropic Messages API](https://docs.anthropic.com/en/api/messages)
- Research report: `~/clawd/projects/research/claude-cli-proxy.md`
