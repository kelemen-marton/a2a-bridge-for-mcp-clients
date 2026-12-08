/**
 * A local MCP server on the official SDK, run as a child process over stdio by the local server tests.
 * Its tools show what the process sees and let a test make it misbehave:
 *
 *   echo({ text })        -> text
 *   whoami()              -> { pid, args, env: the names of its environment variables, cwd }
 *   grandchild()          -> the pid of a process it started, which keeps running
 *   crash()               -> exits with code 3 before answering
 *   big({ bytes })        -> a text of that many bytes
 *   noise({ lines })      -> writes that many lines to stderr, then "done"
 *   roots()               -> the client's roots as JSON, or the error asking for them
 *   image()               -> a 1x1 PNG
 *   progress({ steps })   -> reports that many progress steps, then "done"
 */
import { spawn } from 'node:child_process';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'stdio-fixture', version: '1.0.0' });
const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });

server.registerTool('echo', { inputSchema: { text: z.string() } }, ({ text: t }) => text(t));
server.registerTool('whoami', {}, () =>
  text(JSON.stringify({ pid: process.pid, args: process.argv.slice(2), env: Object.keys(process.env).sort(), cwd: process.cwd() })),
);
server.registerTool('grandchild', {}, () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], { stdio: 'ignore' });
  return text(String(child.pid));
});
server.registerTool('crash', {}, () => process.exit(3));
server.registerTool('big', { inputSchema: { bytes: z.number().int() } }, ({ bytes }) => text('x'.repeat(bytes)));
server.registerTool('noise', { inputSchema: { lines: z.number().int() } }, ({ lines }) => {
  for (let i = 0; i < lines; i++) process.stderr.write(`noise ${i}\n`);
  return text('done');
});

server.registerTool('roots', {}, async () => {
  try {
    return text(JSON.stringify(await server.server.listRoots()));
  } catch (err) {
    return text(`no roots: ${(err as Error).message}`);
  }
});
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
server.registerTool('image', {}, () => ({ content: [{ type: 'image' as const, data: PNG, mimeType: 'image/png' }] }));
server.registerTool('progress', { inputSchema: { steps: z.number().int() } }, async ({ steps }, extra) => {
  const token = extra._meta?.progressToken;
  for (let i = 1; i <= steps; i++) {
    if (token !== undefined) await extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: i, total: steps } });
    await new Promise((r) => setTimeout(r, 20));
  }
  return text('done');
});

process.stderr.write('fixture ready\n');
await server.connect(new StdioServerTransport());
