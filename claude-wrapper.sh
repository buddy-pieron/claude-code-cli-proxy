#!/usr/bin/env bash
# claude-wrapper.sh
#
# Drop-in wrapper for the `claude` CLI binary.
# Use this as CLAUDE_BIN when `claude` is not globally installed:
#
#   CLAUDE_BIN=/path/to/claude-wrapper.sh node server.js
#
# Resolution order:
#   1. $CLAUDE_ACTUAL_BIN (explicit override)
#   2. claude in PATH
#   3. ~/.local/bin/claude
#   4. npx @anthropic-ai/claude-code (slow — installs on first run)

if [ -n "$CLAUDE_ACTUAL_BIN" ]; then
  exec "$CLAUDE_ACTUAL_BIN" "$@"
fi

if command -v claude &>/dev/null; then
  exec claude "$@"
fi

if [ -x "$HOME/.local/bin/claude" ]; then
  exec "$HOME/.local/bin/claude" "$@"
fi

# Last resort: npx (adds ~2s overhead per call but requires no global install)
exec npx --yes @anthropic-ai/claude-code "$@"
