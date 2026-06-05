/**
 * MCP Config — temporary MCP JSON config file management.
 *
 * Creates a temp directory with an mcp.json file that points Claude CLI
 * at the per-request MCP loopback server. Provides cleanup to remove the
 * temp directory when the request is done.
 */

import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

/**
 * Write a temporary MCP config file for Claude CLI.
 *
 * Creates a temp directory in os.tmpdir() with pattern 'hermes-mcp-XXXXXX',
 * writes an mcp.json inside it pointing at the loopback MCP server on
 * 127.0.0.1:{port}/mcp with the given bearer token inlined.
 *
 * @param {number} port - The loopback MCP server port
 * @param {string} token - The bearer token for authentication
 * @returns {{ configPath: string, cleanup: () => void }}
 */
export function writeMcpConfig(port, token) {
  // Create temp directory — mkdtempSync appends random chars to the prefix
  const tempDir = mkdtempSync(join(tmpdir(), 'hermes-mcp-'));

  const configPath = join(tempDir, 'mcp.json');

  const config = {
    mcpServers: {
      hermes: {
        type: 'http',
        url: `http://127.0.0.1:${port}/mcp`,
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    },
  };

  writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');

  let cleaned = false;

  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    try {
      if (existsSync(tempDir)) {
        rmSync(tempDir, { recursive: true, force: true });
      }
    } catch (_err) {
      // Best-effort cleanup — temp dir will be reclaimed by OS eventually
    }
  }

  return { configPath, cleanup };
}
