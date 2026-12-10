/**
 * Forwarded prompts are listed from every site side by side, each within a deadline, and merged in site
 * order: one slow or hung site neither delays the others nor changes which definition is used.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it, mock } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { Prompt } from '@modelcontextprotocol/sdk/types.js';
import type { ForwardedMcpServer } from '../src/plain.ts';
import { RelayRouter } from '../src/plain-relay.ts';
import { parseProfiles } from '../src/profiles.ts';

let logged = '';
before(() => mock.method(console, 'error', (...args: unknown[]) => void (logged += `${args.join(' ')}\n`)));
after(() => mock.restoreAll());

describe('plain MCP mode: listing prompts from many sites', () => {
  it('lists sites side by side, skips a hung one after the deadline, and keeps the first site’s definition', async () => {
    const profile = parseProfiles({
      agents: { mon: { mcpTools: { url: 'https://{site}/mcp' }, mcpMode: 'plain', auth: { type: 'none' }, relay: { prompts: true }, sites: ['hung.example.com', 'late.example.com', 'quick.example.com'] } },
    }).integrations.get('mon')!;
    const prompt = (name: string, description: string): Prompt => ({ name, description });
    const answers: Record<string, () => Promise<Prompt[]>> = {
      'hung.example.com': () => new Promise(() => {}),
      'late.example.com': () => new Promise((resolve) => setTimeout(() => resolve([prompt('report', 'From late.')]), 150)),
      'quick.example.com': async () => [prompt('report', 'From quick.'), prompt('quick-only', 'Only here.')],
    };
    const agent = {
      profile,
      sites: profile.sites,
      siteClient: async (site: string) => ({
        serverCapabilities: async () => ({ prompts: {} }),
        use: async () => ({ prompts: await answers[site]!() }),
      }),
    } as unknown as ForwardedMcpServer;
    const server = new Server({ name: 't', version: '0' }, { capabilities: { prompts: {} } });
    new RelayRouter({ servers: new Map([['mon', agent]]), askForSite: async () => 'quick.example.com', listDeadlineMs: 400 }).register(server, { prompts: {} });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'c', version: '0' });
    await Promise.all([server.connect(b), client.connect(a)]);

    const started = Date.now();
    const { prompts } = await client.listPrompts();
    const took = Date.now() - started;
    assert.ok(took < 700, `listed in ${took} ms: the sites ran side by side`);
    assert.deepEqual(prompts.map((p) => p.name), ['mon__report', 'mon__quick-only']);
    // late.example.com comes before quick.example.com, so its definition is used, though it answered later.
    assert.match(prompts[0]!.description!, /From late\.$/);
    assert.match(prompts[0]!.arguments!.at(-1)!.description!, /late\.example\.com, quick\.example\.com\./);
    assert.match(logged, /mon@hung\.example\.com: could not list its prompts: listing took longer than 0\.4 s/);
    await client.close();
  });
});
