/**
 * Translation layer between Anthropic Messages API and Claude CLI subprocess.
 *
 * Anthropic Messages API → Claude CLI subprocess  (request translation)
 * Claude CLI JSON/stream-json output → Anthropic Messages API format  (response translation)
 */

import crypto from 'crypto';

// ─── Request translation ──────────────────────────────────────────────────────

/**
 * Extract plain text from an Anthropic content value.
 * Content can be a string OR an array of content blocks.
 */
export function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter(c => c.type === 'text')
      .map(c => c.text)
      .join('');
  }
  return String(content ?? '');
}

/**
 * Convert an Anthropic messages array into a single prompt string for `claude -p`.
 *
 * Single-turn: just the user's text.
 * Multi-turn: Human/Assistant dialogue format, which Claude understands natively.
 */
export function messagesToPrompt(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return '';

  // Filter out system messages (handled via --system-prompt flag)
  const conversationMessages = messages.filter(m => m.role !== 'system');

  if (conversationMessages.length === 0) return '';

  // Single user turn — simplest case
  if (conversationMessages.length === 1 && conversationMessages[0].role === 'user') {
    return extractText(conversationMessages[0].content);
  }

  // Multi-turn: format as Human/Assistant conversation
  const turns = [];
  for (const msg of conversationMessages) {
    const text = extractText(msg.content);
    if (msg.role === 'user') {
      turns.push(`Human: ${text}`);
    } else if (msg.role === 'assistant') {
      turns.push(`Assistant: ${text}`);
    }
  }

  // Ensure the conversation ends with a Human turn
  // (Claude will continue as Assistant)
  const lastMsg = conversationMessages[conversationMessages.length - 1];
  if (lastMsg.role !== 'user') {
    turns.push('Human: Please continue.');
  }

  return turns.join('\n\n');
}

/**
 * Extract system prompt from messages array or top-level system field.
 */
export function extractSystemPrompt(body) {
  // Top-level system field (Anthropic Messages API format)
  if (typeof body.system === 'string') return body.system;
  if (Array.isArray(body.system)) {
    return body.system
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('\n\n');
  }

  // System message in the messages array (OpenAI-compat format)
  const systemMsg = (body.messages || []).find(m => m.role === 'system');
  if (systemMsg) return extractText(systemMsg.content);

  return null;
}

/**
 * Translate a full Anthropic Messages API request body into CLI parameters.
 *
 * @param {object} body - Parsed request body
 * @returns {{ prompt, systemPrompt, model, stream, hasTools }}
 */
export function translateRequest(body) {
  const prompt = messagesToPrompt(body.messages || []);
  const systemPrompt = extractSystemPrompt(body);
  const model = body.model || null;
  const stream = body.stream === true;

  // Detect tool use — we support limited tool mapping (documented in README)
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0;

  return { prompt, systemPrompt, model, stream, hasTools };
}

// ─── Response translation ─────────────────────────────────────────────────────

/**
 * Generate a Anthropic-style message ID.
 */
export function generateMessageId() {
  return `msg_${crypto.randomBytes(12).toString('base64url')}`;
}

/**
 * Estimate token counts (rough approximation: 1 token ≈ 4 chars).
 * The actual counts come from the CLI when available.
 */
function estimateTokens(text) {
  return Math.ceil((text || '').length / 4);
}

/**
 * Truncate a string to maxLen characters, appending '...' if truncated.
 * Collapses newlines to spaces for single-line summaries.
 */
function _truncate(str, maxLen) {
  if (!str) return '';
  const oneLine = str.replace(/[\r\n]+/g, ' ').trim();
  if (oneLine.length <= maxLen) return oneLine;
  return oneLine.slice(0, maxLen - 3) + '...';
}

/**
 * Convert claude CLI `--output-format json` result to Anthropic Messages API response.
 *
 * CLI JSON shape:
 * {
 *   type: "result",
 *   subtype: "success" | "error_during_execution",
 *   result: "<text>",
 *   is_error: false,
 *   session_id: "...",
 *   total_cost_usd: 0.001,
 *   usage: { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens }
 * }
 */
export function cliJsonToMessagesResponse(cliResult, requestedModel) {
  const text = cliResult.result || '';
  const usage = cliResult.usage || {};
  const inputTokens = usage.input_tokens || estimateTokens(''); // input not easily known
  const outputTokens = usage.output_tokens || estimateTokens(text);
  const model = requestedModel || 'claude-cli';

  return {
    id: generateMessageId(),
    type: 'message',
    role: 'assistant',
    content: [
      { type: 'text', text },
    ],
    model,
    stop_reason: cliResult.is_error ? 'stop_sequence' : 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
    },
  };
}

/**
 * Build an Anthropic API error response body.
 */
export function buildErrorResponse(type, message, httpStatus) {
  return {
    type: 'error',
    error: {
      type: type || 'api_error',
      message: message || 'Internal server error',
    },
  };
}

// ─── SSE streaming translation ────────────────────────────────────────────────

/**
 * SSE event emitter helper.
 * Returns a string ready to write to an HTTP response.
 */
export function sseEvent(eventType, data) {
  const json = typeof data === 'string' ? data : JSON.stringify(data);
  if (eventType) {
    return `event: ${eventType}\ndata: ${json}\n\n`;
  }
  return `data: ${json}\n\n`;
}

/**
 * StreamTranslator: tracks state across multiple CLI stream-json events
 * and emits Anthropic SSE events.
 *
 * Usage:
 *   const t = new StreamTranslator(model, messageId);
 *   t.start()  → SSE preamble events (message_start, content_block_start)
 *   t.event(cliEvent) → array of SSE strings for this CLI event
 *   t.end(usage) → SSE closing events (content_block_stop, message_delta, message_stop)
 */
export class StreamTranslator {
  constructor(model, messageId) {
    this.model = model || 'claude-cli';
    this.messageId = messageId || generateMessageId();
    this.lastKnownText = '';
    this.inputTokens = 0;
    this.outputTokens = 0;
    this.startedContentBlock = false;
    this.seenToolUseIds = new Set();
    this.toolCallCount = 0;
    this.suppressToolText = process.env.SUPPRESS_TOOL_TEXT === '1';
  }

  /**
   * Emit the SSE preamble: message_start + ping + content_block_start.
   */
  start() {
    const events = [];

    events.push(sseEvent('message_start', {
      type: 'message_start',
      message: {
        id: this.messageId,
        type: 'message',
        role: 'assistant',
        content: [],
        model: this.model,
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    }));

    events.push(sseEvent('ping', { type: 'ping' }));

    events.push(sseEvent('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    }));

    this.startedContentBlock = true;
    return events;
  }

  /**
   * Process one CLI stream-json event. Returns array of SSE strings to emit.
   *
   * CLI event types we care about:
   *   - "system"    → init, ignore
   *   - "assistant" → partial message, diff text to emit deltas
   *   - "result"    → final result with usage; call end() separately
   */
  event(cliEvent) {
    if (!cliEvent || !cliEvent.type) return [];

    if (cliEvent.type === 'assistant' && cliEvent.message) {
      return this._handleAssistantEvent(cliEvent.message);
    }

    if (cliEvent.type === 'user' && cliEvent.message) {
      return this._handleToolResultEvent(cliEvent);
    }

    if (cliEvent.type === 'result') {
      // Store usage for end()
      if (cliEvent.usage) {
        this.inputTokens = cliEvent.usage.input_tokens || 0;
        this.outputTokens = cliEvent.usage.output_tokens || 0;
      }
      // Any remaining text delta is already emitted; result just signals completion.
      return [];
    }

    return []; // Ignore: system, etc.
  }

  /**
   * Extract current text from an assistant message and emit deltas.
   * Handles both text blocks and tool_use blocks (surfaced as descriptive text).
   */
  _handleAssistantEvent(message) {
    const content = message.content || [];
    const events = [];

    // --- Handle text blocks (diff-based, as before) ---
    const currentText = content
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('');

    if (currentText !== this.lastKnownText) {
      let delta;
      if (currentText.startsWith(this.lastKnownText)) {
        // Normal case: same assistant turn, text grew — emit the appended tail.
        delta = currentText.slice(this.lastKnownText.length);
      } else {
        // The CLI started a NEW assistant turn (e.g. after a tool call), so its
        // text no longer extends what we've seen. Slicing by the stale offset
        // here would chop the HEAD off the new turn's text and emit a corrupted
        // tail jammed onto the prior text (the "ternal reasoning"/"t's on me"
        // leak). Treat it as a fresh segment instead.
        delta = (this.lastKnownText ? '\n\n' : '') + currentText;
      }
      this.lastKnownText = currentText;

      if (delta) {
        events.push(sseEvent('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: delta },
        }));
      }
    }

    for (const block of content) {
      if (block.type !== 'tool_use') continue;
      if (this.seenToolUseIds.has(block.id)) continue;

      this.seenToolUseIds.add(block.id);
      this.toolCallCount++;

      if (this.suppressToolText) continue;

      // Build descriptive text with truncated input params
      let paramsText = '';
      if (block.input != null) {
        try {
          const raw = typeof block.input === 'string' ? block.input : JSON.stringify(block.input);
          paramsText = raw.length > 200 ? raw.slice(0, 197) + '...' : raw;
        } catch (_) {
          paramsText = '(...)';
        }
      }

      const toolText = paramsText
        ? `\n[Calling tool: ${block.name}(${paramsText})]\n`
        : `\n[Calling tool: ${block.name}]\n`;
      events.push(sseEvent('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: toolText },
      }));
    }

    return events;
  }

  /**
   * Handle a tool result event from CLI stream-json.
   * Emits a text delta summarizing the result.
   */
  _handleToolResultEvent(cliEvent) {
    if (this.suppressToolText) return [];

    const message = cliEvent.message || {};
    const content = message.content || [];
    const events = [];

    for (const block of content) {
      if (block.type !== 'tool_result') continue;

      let summary = '';
      const nested = block.content;
      if (typeof nested === 'string') {
        summary = _truncate(nested, 500);
      } else if (Array.isArray(nested)) {
        const texts = nested
          .filter(b => b.type === 'text')
          .map(b => b.text);
        if (texts.length > 0) {
          summary = _truncate(texts.join(' '), 500);
        }
      }

      if (!summary && cliEvent.tool_use_result) {
        summary = _truncate(JSON.stringify(cliEvent.tool_use_result), 500);
      }

      if (!summary) summary = '(completed)';

      events.push(sseEvent('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: `\n[Tool result: ${summary}]\n` },
      }));
    }

    return events;
  }

  /**
   * Emit closing SSE events.
   */
  end(stopReason = 'end_turn') {
    const events = [];

    events.push(sseEvent('content_block_stop', {
      type: 'content_block_stop',
      index: 0,
    }));

    const usageMeta = {
      output_tokens: this.outputTokens || estimateTokens(this.lastKnownText),
    };
    if (this.toolCallCount > 0) {
      usageMeta.tool_calls = this.toolCallCount;
    }

    events.push(sseEvent('message_delta', {
      type: 'message_delta',
      delta: {
        stop_reason: stopReason,
        stop_sequence: null,
      },
      usage: usageMeta,
    }));

    events.push(sseEvent('message_stop', { type: 'message_stop' }));

    return events;
  }

  /**
   * Emit an error event in SSE format.
   */
  errorEvent(type, message) {
    return [
      sseEvent('error', {
        type: 'error',
        error: { type, message },
      }),
    ];
  }
}
