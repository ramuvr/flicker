#!/usr/bin/env node
'use strict';

// MCP server (stdio) offering one tool: create a one-time link for a piece of text.
// It runs on the user's own machine, started by their AI client (Claude Desktop, Claude
// Code, etc.). The text is encrypted locally before anything is sent; the site receives
// ciphertext only. There is deliberately no tool to open or reveal links, so a revealed
// secret can never be pulled into an AI conversation through this server.
//
// Settings (environment, set in the AI client's MCP configuration):
//   FLICKER_URL      the site address, https://... (http://localhost only for testing)
//   FLICKER_API_KEY  an API key issued with admin/flicker-keys.js

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const z = require('zod');
const { loadConfig, createSecretLink, EXPIRY_PRESETS, MAX_PLAINTEXT_BYTES } = require('../lib/flicker-client.js');

let config;
try {
  config = loadConfig();
} catch (e) {
  // stdout carries the MCP protocol, so diagnostics go to stderr only.
  console.error(`flicker MCP server cannot start: ${e.message}`);
  process.exit(1);
}

const server = new McpServer({ name: 'flicker', version: '1.0.0' });

server.registerTool(
  'create_secret_link',
  {
    title: 'Create one-time secret link',
    description:
      'Encrypts the given text on this machine and returns a link that can be opened once, then self-destructs. ' +
      'Use only when the user asks to share something securely as a one-time link. ' +
      'Return the link to the user; do not repeat the secret text in your reply. ' +
      'The link expires after expires_in (default 24h) or when first opened, whichever comes first. ' +
      'The server may allow only some of the expiry choices.',
    inputSchema: {
      text: z.string().min(1).describe('The secret to share (up to about 192 KB).'),
      expires_in: z.enum(Object.keys(EXPIRY_PRESETS)).default('24h').describe('How long the link works if nobody opens it.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async ({ text, expires_in: expiresIn }) => {
    if (Buffer.byteLength(text, 'utf8') > MAX_PLAINTEXT_BYTES) {
      return { isError: true, content: [{ type: 'text', text: `The text is too long (limit ${MAX_PLAINTEXT_BYTES} bytes).` }] };
    }
    try {
      const { link, expiresAt } = await createSecretLink(text, expiresIn, config);
      return { content: [{ type: 'text', text: `One-time link (works once; expires ${expiresAt} if unopened):\n${link}` }] };
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: `Could not create the link: ${e.message}` }] };
    }
  },
);

server.connect(new StdioServerTransport()).catch((e) => {
  console.error(`flicker MCP server stopped: ${e.message}`);
  process.exit(1);
});
