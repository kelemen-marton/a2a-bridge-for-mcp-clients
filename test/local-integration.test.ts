/**
 * Local servers end to end (docs/design/local-stdio-servers.md, "Testing"): a real MCP client talks to the bridge,
 * which runs test/fixtures/stdio-mcp-server.ts as a child process over stdio, in two environments with different
 * parameters. Tool calls with text, an image and progress; a crash mid-call and the restart; roots with and without
 * the opt-in; and no process left once the client has gone.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema, ListRootsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { activate } from '../src/activation.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { parseProfiles, type Profiles } from '../src/profiles.ts';
import { createServer } from '../src/server.ts';

const FIXTURE = fileURLToPath(new URL('./fixtures/stdio-mcp-server.ts', import.meta.url));
const ROOT = { uri: 'file:///work/project', name: 'project' };
const posix = process.platform !== 'win32';

const textOf = (result: CallToolResult): string => result.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
/** The fixture's own answer, without the bridge's delimiters around it. */
const answer = (result: CallToolResult): string => /<agent-answer>\n([\s\S]*?)\n<\/agent-answer>/.exec(textOf(result))?.[1] ?? textOf(result);

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  return !alive(pid);
}

let dir: string;
let config: Config;
let profiles: Profiles;
/** Clients still open, closed after the tests even when one fails (their bridges stop the servers). */
const open = new Set<Client>();

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ptc-local-'));
  config = loadConfig({ PTC_CREDENTIALS_DIR: join(dir, 'credentials') });
  profiles = parseProfiles({
    agents: {
      files: {
        mcpMode: 'plain',
        description: 'The fixture, with roots',
        mcpTools: { command: process.execPath, args: [FIXTURE, 'base'] },
        instances: { two: { args: ['two'] } },
        relay: { roots: true },
      },
      plainfx: { mcpMode: 'plain', mcpTools: { command: process.execPath, args: [FIXTURE] } },
    },
    environments: { one: 'files, plainfx', two: 'files:two' },
  });
});

after(async () => {
  await Promise.all([...open].map((c) => c.close().catch(() => undefined)));
  await rm(dir, { recursive: true, force: true });
});

/** A client connected to the bridge in one environment, with roots, once the local servers' tools are listed. */
async function connected(environment: string): Promise<Client> {
  const { profiles: active, disabled } = activate(profiles, { PTC_ENV: environment });
  assert.equal(disabled, undefined);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'local-integration', version: '0' }, { capabilities: { roots: { listChanged: true } } });
  client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: [ROOT] }));
  await Promise.all([createServer(config, active).connect(serverTransport), client.connect(clientTransport)]);
  open.add(client);
  client.onclose = () => open.delete(client);
  const wanted = [...active.agents.keys()].map((a) => `${a}__echo`);
  for (let i = 0; i < 100; i++) {
    const names = (await client.listTools()).tools.map((t) => t.name);
    if (wanted.every((w) => names.includes(w))) return client;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`the tools of ${wanted.join(', ')} were not listed`);
}

const call = async (client: Client, name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> =>
  (await client.callTool({ name, arguments: args }, CallToolResultSchema, { timeout: 30_000 })) as CallToolResult;

describe('local servers end to end', () => {
  it('runs each environment with its own parameters, relays text, images and progress, and leaves no process behind', async () => {
    const client = await connected('one');
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(!names.includes('files__connect'), 'listed, so no connect tool');
    assert.equal(answer(await call(client, 'files__echo', { text: 'hi' })), 'hi');

    const files = JSON.parse(answer(await call(client, 'files__whoami')));
    assert.deepEqual(files.args, ['base']);
    const image = await call(client, 'files__image');
    assert.ok(image.content.some((c) => c.type === 'image' && c.mimeType === 'image/png'));

    const progress: number[] = [];
    const done = await client.callTool({ name: 'files__progress', arguments: { steps: 3 } }, CallToolResultSchema, {
      timeout: 30_000,
      onprogress: (p) => progress.push(p.progress),
    });
    assert.equal(answer(done as CallToolResult), 'done');
    assert.ok(progress.length >= 1, 'progress was relayed');

    const listing = await client.callTool({ name: 'list_agents', arguments: {} });
    assert.match(textOf(listing as CallToolResult), /local server: .* base/);

    const other = JSON.parse(answer(await call(client, 'plainfx__whoami'))).pid as number;
    await client.close();
    assert.ok(await gone(files.pid), 'the server stopped with the client');
    assert.ok(await gone(other), 'every local server stopped');
  });

  it('passes the client roots only to the server that opts in', async () => {
    const client = await connected('one');
    assert.deepEqual(JSON.parse(answer(await call(client, 'files__roots'))).roots, [ROOT]);
    assert.match(answer(await call(client, 'plainfx__roots')), /^no roots: /);
    await client.close();
  });

  it('starts a crashed server again on the next call; the call that was running fails', async () => {
    const client = await connected('two');
    const before = JSON.parse(answer(await call(client, 'files__whoami')));
    // The instance's parameters come after the agent's.
    assert.deepEqual(before.args, ['base', 'two']);
    const crashed = await call(client, 'files__crash');
    assert.equal(crashed.isError, true);
    const afterCrash = JSON.parse(answer(await call(client, 'files__whoami')));
    assert.notEqual(afterCrash.pid, before.pid);
    await client.close();
    assert.ok(await gone(afterCrash.pid));
  });

  it('stops what a server started when the client goes', { skip: !posix && 'process groups are POSIX' }, async () => {
    const client = await connected('two');
    const grandchild = Number(answer(await call(client, 'files__grandchild')));
    assert.ok(alive(grandchild));
    await client.close();
    assert.ok(await gone(grandchild));
  });
});
