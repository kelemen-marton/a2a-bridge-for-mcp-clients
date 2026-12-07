#!/usr/bin/env node
// a2a-bridge-for-mcp-clients is now pro-tool-call: run it. stdout is the MCP channel, so the note goes to stderr.
console.error('[a2a-bridge] a2a-bridge-for-mcp-clients is now pro-tool-call; switch your MCP client to `npx -y pro-tool-call` when convenient.');
await import('pro-tool-call/dist/index.js');
