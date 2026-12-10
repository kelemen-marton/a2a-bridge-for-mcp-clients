/**
 * Starting a plain agent: the cached tool lists are read first, and a live list that arrives meanwhile
 * (the client connected and every site was listed at once) is never replaced by an older cached one.
 * A site whose connection is replaced is listed again on the new one, and listened to there.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it, mock } from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Bridge } from '../src/bridge.ts';
import { loadConfig } from '../src/config.ts';
import { ForwardedMcpServer, toolCacheFile } from '../src/plain.ts';
import { parseProfiles } from '../src/profiles.ts';
import { PrivateJsonFile } from '../src/store.ts';

before(() => mock.method(console, 'error', () => undefined));
after(() => mock.restoreAll());

describe('plain MCP mode: starting', () => {
  let dir: string;
  before(async () => (dir = await mkdtemp(join(tmpdir(), 'a2a-start-'))));
  after(() => rm(dir, { recursive: true, force: true }));

  it('keeps a live list that arrives while the cached one is read', async () => {
    const config = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: dir, A2A_BRIDGE_USER_SITES: join(dir, 'user-sites.json') });
    const profile = parseProfiles({ agents: { mon: { mcpTools: { url: 'https://mcp.example.com/mcp' }, mcpMode: 'plain', auth: { type: 'none' }, relay: { apps: 'never' } } } }).integrations.get('mon')!;
    const tool = (name: string): Tool => ({ name, inputSchema: { type: 'object' } });
    await new PrivateJsonFile(toolCacheFile(config, 'mon', undefined)).save({ tools: [tool('old')] });
    const bridge = {
      identify: async () => undefined,
      plain: { listTools: async () => [tool('live')], tools: undefined, watch: () => undefined, setLoggingLevel: async () => undefined },
    } as unknown as Bridge;
    const agent = new ForwardedMcpServer(profile, {
      server: new McpServer({ name: 't', version: '0' }),
      config,
      getBridge: async () => bridge,
      askForSite: () => Promise.reject(new Error('not asked')),
      errorResult: () => ({ content: [] }),
      confirm: async () => undefined,
    });
    // As when the client connects at once: the live listing starts while start() reads the cache.
    await Promise.all([agent.start({ listInBackground: false }), agent.refresh(undefined)]);
    assert.deepEqual(agent.exposedNames, ['mon__live']);
  });

  it('lists a site again on a new connection, and listens to it', async () => {
    const config = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: join(dir, 'b'), A2A_BRIDGE_USER_SITES: join(dir, 'user-sites.json') });
    const profile = parseProfiles({ agents: { mon: { mcpTools: { url: 'https://mcp.example.com/mcp' }, mcpMode: 'plain', auth: { type: 'none' }, relay: { apps: 'never' } } } }).integrations.get('mon')!;
    const tool = (name: string): Tool => ({ name, inputSchema: { type: 'object' } });
    const watched: string[] = [];
    const connection = (name: string) =>
      ({
        identify: async () => undefined,
        plain: { listTools: async () => [tool(name)], tools: undefined, watch: () => void watched.push(name), setLoggingLevel: async () => undefined },
      }) as unknown as Bridge;
    let current = connection('first');
    const agent = new ForwardedMcpServer(profile, {
      server: new McpServer({ name: 't', version: '0' }),
      config,
      getBridge: async () => current,
      askForSite: () => Promise.reject(new Error('not asked')),
      errorResult: () => ({ content: [] }),
      confirm: async () => undefined,
    });
    await agent.start({ listInBackground: true });
    assert.deepEqual(agent.exposedNames, ['mon__first']);
    current = connection('second');
    agent.connectionReplaced(undefined);
    for (let i = 0; i < 50 && agent.exposedNames[0] !== 'mon__second'; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(agent.exposedNames, ['mon__second']);
    assert.deepEqual(watched, ['first', 'second']);
  });
});
