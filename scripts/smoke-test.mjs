// Starts the built MCP server over stdio, initialises it and checks tools/list. Pass another entry point (an unpacked
// .mcpb's dist/index.js) to check that instead of dist/index.js.
// Cross-platform (CI runs it on Linux, macOS and Windows).
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const expected = ['ask_agent', 'list_agents', 'list_agent_tasks', 'get_agent_skills', 'get_agent_task', 'cancel_agent_task'];
const home = mkdtempSync(join(tmpdir(), 'ptc-smoke-'));
const child = spawn(process.execPath, [process.argv[2] ?? 'dist/index.js'], {
  stdio: ['pipe', 'pipe', 'inherit'],
  // An empty config dir: the built-in Rovo preset, no network needed for tools/list.
  // A minimal environment: no developer secrets or credential paths reach the server.
  env: {
    PATH: process.env.PATH,
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    XDG_CONFIG_HOME: home,
    HOME: home,
    USERPROFILE: home,
    PTC_PROFILES: join(home, 'none.json'),
  },
});
const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
let buffer = '';
const timer = setTimeout(() => fail('no tools/list answer within 15 s'), 15_000);

function fail(message) {
  console.error(message);
  child.kill();
  rmSync(home, { recursive: true, force: true });
  process.exit(1);
}

child.stdout.on('data', (chunk) => {
  buffer += chunk;
  for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id === 1) {
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    } else if (msg.id === 2) {
      clearTimeout(timer);
      const tools = msg.result?.tools?.map((t) => t.name) ?? [];
      if (expected.some((t) => !tools.includes(t))) fail(`tools/list returned ${tools.join(', ')}`);
      console.log('tools:', tools.join(', '));
      child.stdin.end();
      child.kill();
      rmSync(home, { recursive: true, force: true });
    }
  }
});

send({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ci', version: '0' } },
});
