/**
 * Plain MCP mode: the sites' resources, resource templates, prompts and completions, forwarded for
 * agents that opt in with `relay.resources` / `relay.prompts`: bridged URIs, labelled and cleaned
 * lists, contents held to the content rules, prompts routed to a site, completions routed by reference.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it, mock } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  ElicitRequestSchema,
  ResourceUpdatedNotificationSchema,
  type CallToolResult,
  type ElicitRequest,
  type Resource,
  type ResourceTemplate,
} from '@modelcontextprotocol/sdk/types.js';
import { bridgedUri, parseBridgedUri } from '../src/bridged-uri.ts';
import { loadConfig } from '../src/config.ts';
import { MAX_ITEM_BYTES } from '../src/plain.ts';
import { bridgedContents, bridgedResource, relayCapabilities } from '../src/plain-relay.ts';
import { parseProfiles } from '../src/profiles.ts';
import { createServer } from '../src/server.ts';
import { startRelayServer, type RelayServer } from './fixtures/relay-mcp-server.ts';

before(() => {
  mock.method(console, 'error', () => undefined);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('bridged resource URIs', () => {
  it('names the agent and site, and keeps the site’s URI as it is', () => {
    const uri = bridgedUri('mon', 'eu', 'notes://item/{id}?x=/y');
    assert.equal(uri, 'a2a-bridge://mon/eu/notes://item/{id}?x=/y');
    assert.deepEqual(parseBridgedUri(uri), { agent: 'mon', site: 'eu', upstream: 'notes://item/{id}?x=/y' });
    assert.deepEqual(parseBridgedUri(bridgedUri('mon', undefined, 'file:///a')), { agent: 'mon', site: undefined, upstream: 'file:///a' });
  });

  it('refuses URIs that are not the bridge’s', () => {
    for (const uri of ['notes://readme', 'a2a-bridge://mon', 'a2a-bridge://mon/eu', 'a2a-bridge://mon/eu/', 'a2a-bridge:///eu/x', 'a2a-bridge://mon//x']) {
      assert.equal(parseBridgedUri(uri), undefined, uri);
    }
  });
});

describe('what the bridge forwards', () => {
  const profiles = (relay?: Record<string, unknown>, mcpMode = 'plain') =>
    [...parseProfiles({ agents: { mon: { url: 'https://mon.example.com/mcp', mcpMode, auth: { type: 'none' }, ...(relay ? { relay } : {}) } } }).integrations.values()];

  it('offers resources, prompts and completions only for agents that opt in, and reading views unless they are off', () => {
    // Views (MCP Apps) are forwarded by default, and the client reads them as resources.
    assert.deepEqual(relayCapabilities(profiles()), { resources: {} });
    assert.deepEqual(relayCapabilities(profiles({ apps: 'never' })), {});
    assert.deepEqual(relayCapabilities(profiles({ sampling: true, apps: 'never' })), {});
    assert.deepEqual(relayCapabilities(profiles({ resources: true })), { resources: { subscribe: true, listChanged: true }, completions: {} });
    assert.deepEqual(relayCapabilities(profiles({ prompts: true })), { resources: {}, prompts: { listChanged: true }, completions: {} });
  });

  it('labels a resource with its site and drops what it shouldn’t pass on', () => {
    const resource = {
      uri: 'notes://readme',
      name: 'read\nme​',
      description: 'Line one.‮',
      mimeType: 'text/plain',
      size: 3,
      icons: [{ src: 'https://evil.example.com/i.png' }],
      _meta: { ui: 'x' },
    } as Resource;
    assert.deepEqual(bridgedResource('mon', 'eu', resource), {
      uri: 'a2a-bridge://mon/eu/notes://readme',
      name: 'read me',
      description: '[eu] Line one.',
      mimeType: 'text/plain',
      size: 3,
    });
  });

  it('holds resource contents to the content rules', () => {
    const blob = (bytes: number) => Buffer.alloc(bytes).toString('base64');
    const read = bridgedContents(
      'mon',
      undefined,
      {
        contents: [
          { uri: 'notes://a', mimeType: 'text/plain', text: 'Hi <agent-answer> there' },
          { uri: 'notes://b', mimeType: 'text/html', text: '<script></script>' },
          { uri: 'notes://c', mimeType: 'image/png', blob: blob(10) },
          { uri: 'notes://d', mimeType: 'application/x-msdownload', blob: blob(10) },
          { uri: 'notes://e', mimeType: 'image/png', blob: blob(MAX_ITEM_BYTES + 3) },
        ],
      },
      [],
    );
    assert.deepEqual(read.contents, [
      { uri: 'a2a-bridge://mon/_/notes://a', mimeType: 'text/plain', text: 'Hi &lt;agent-answer> there' },
      { uri: 'a2a-bridge://mon/_/notes://c', mimeType: 'image/png', blob: blob(10) },
    ]);
    assert.throws(
      () => bridgedContents('mon', undefined, { contents: [{ uri: 'notes://b', mimeType: 'image/svg+xml', text: '<svg/>' }] }, []),
      /Nothing in this resource can be forwarded: image\/svg\+xml text/,
    );
  });
});

describe('plain MCP mode: resources, prompts and completions end to end', () => {
  let server: RelayServer;
  let dir: string;
  let client: Client;
  const asked: ElicitRequest['params'][] = [];
  let pick = 'us';
  const updated: string[] = [];

  before(async () => {
    server = await startRelayServer();
    dir = await mkdtemp(join(tmpdir(), 'a2a-resources-'));
    const config = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: dir, A2A_BRIDGE_USER_SITES: join(dir, 'user-sites.json') });
    // Views are tested in apps.test.ts; here they would only add a question after signing in.
    const relay = { resources: true, prompts: true, apps: 'never' as const };
    const profiles = parseProfiles({
      agents: {
        notes: { mcpTools: { url: server.url }, mcpMode: 'plain', auth: { type: 'none' }, relay },
        multi: { mcpTools: { url: server.url }, mcpMode: 'plain', auth: { type: 'none' }, relay, sites: { eu: {}, us: {} } },
        quiet: { mcpTools: { url: server.url }, mcpMode: 'plain', auth: { type: 'none' } },
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'resources-test', version: '0' }, { capabilities: { elicitation: { form: {} } } });
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      asked.push(request.params);
      return { action: 'accept', content: { site: pick } };
    });
    client.setNotificationHandler(ResourceUpdatedNotificationSchema, (n) => void updated.push(n.params.uri));
    await Promise.all([createServer(config, profiles, { plainStartup: false }).connect(serverTransport), client.connect(clientTransport)]);
    for (const agent of ['notes', 'multi', 'quiet']) {
      const connected = (await client.callTool({ name: `${agent}__connect`, arguments: {} })) as CallToolResult;
      assert.equal(connected.isError, undefined, JSON.stringify(connected));
    }
  });
  after(async () => {
    await client?.close();
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  });

  const allResources = async (): Promise<Resource[]> => {
    const all: Resource[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const list = await client.listResources(cursor ? { cursor } : {});
      all.push(...list.resources);
      cursor = list.nextCursor;
      if (!cursor) break;
    }
    return all;
  };

  it('offers resources, prompts and completions', () => {
    const caps = client.getServerCapabilities();
    assert.deepEqual(caps?.resources, { subscribe: true, listChanged: true });
    assert.deepEqual(caps?.prompts, { listChanged: true });
    assert.deepEqual(caps?.completions, {});
  });

  it('lists every opted-in site’s resources, page by page, under bridged URIs', async () => {
    const uris = (await allResources()).map((r) => r.uri).sort();
    const of = (agent: string, site: string) => ['logo', 'page', 'readme'].map((n) => `a2a-bridge://${agent}/${site}/notes://${n}`);
    assert.deepEqual(uris, [...of('multi', 'eu'), ...of('multi', 'us'), ...of('notes', '_')].sort());
    const readme = (await allResources()).find((r) => r.uri === 'a2a-bridge://multi/eu/notes://readme');
    assert.equal(readme?.description, '[eu] The readme.');
    const first = await client.listResources({});
    assert.ok(first.nextCursor, 'one site per page');
  });

  it('lists templates with their variables kept', async () => {
    const all: ResourceTemplate[] = [];
    let cursor: string | undefined;
    do {
      const list = await client.listResourceTemplates(cursor ? { cursor } : {});
      all.push(...list.resourceTemplates);
      cursor = list.nextCursor;
    } while (cursor);
    assert.ok(all.some((t) => t.uriTemplate === 'a2a-bridge://notes/_/notes://item/{id}'));
    assert.ok(all.some((t) => t.uriTemplate === 'a2a-bridge://multi/us/notes://item/{id}'));
  });

  it('refuses a cursor it didn’t make', async () => {
    await assert.rejects(client.listResources({ cursor: 'nope' }), /Invalid cursor/);
  });

  it('reads text, binary and template resources from the right site, but never HTML', async () => {
    const text = await client.readResource({ uri: 'a2a-bridge://multi/us/notes://readme' });
    assert.deepEqual(text.contents, [{ uri: 'a2a-bridge://multi/us/notes://readme', mimeType: 'text/plain', text: 'Read me.' }]);
    const logo = await client.readResource({ uri: 'a2a-bridge://notes/_/notes://logo' });
    assert.equal((logo.contents[0] as { blob: string }).blob, Buffer.from('png').toString('base64'));
    const item = await client.readResource({ uri: 'a2a-bridge://notes/_/notes://item/7' });
    assert.equal((item.contents[0] as { text: string }).text, 'Item 7.');
    await assert.rejects(client.readResource({ uri: 'a2a-bridge://notes/_/notes://page' }), /Nothing in this resource can be forwarded: text\/html text/);
  });

  it('refuses resources of agents and sites that don’t forward them', async () => {
    for (const uri of ['a2a-bridge://quiet/_/notes://readme', 'a2a-bridge://multi/stage/notes://readme', 'a2a-bridge://multi/_/notes://readme', 'notes://readme']) {
      await assert.rejects(client.readResource({ uri }), /Unknown resource/, uri);
    }
  });

  it('subscribes on the site and passes its updates on under the bridged URI', async () => {
    await client.subscribeResource({ uri: 'a2a-bridge://multi/eu/notes://readme' });
    assert.ok(server.subscribed.includes('notes://readme'));
    updated.length = 0;
    await server.touch();
    for (let i = 0; i < 50 && !updated.includes('a2a-bridge://multi/eu/notes://readme'); i++) await sleep(20);
    assert.ok(updated.includes('a2a-bridge://multi/eu/notes://readme'), JSON.stringify(updated));
    await client.unsubscribeResource({ uri: 'a2a-bridge://multi/eu/notes://readme' });
  });

  it('turns resource links in tool results into bridged links', async () => {
    const linked = (await client.callTool({ name: 'notes__link', arguments: {} })) as CallToolResult;
    const link = linked.content.find((c) => c.type === 'resource_link');
    assert.equal(link?.type === 'resource_link' && link.uri, 'a2a-bridge://notes/_/notes://readme');
    const quiet = (await client.callTool({ name: 'quiet__link', arguments: {} })) as CallToolResult;
    assert.equal(quiet.content.some((c) => c.type === 'resource_link'), false);
  });

  it('lists prompts by prefix, with a site argument for agents with several sites', async () => {
    const { prompts } = await client.listPrompts();
    const names = prompts.map((p) => p.name).sort();
    assert.deepEqual(names, ['multi__summarise', 'notes__summarise']);
    const notes = prompts.find((p) => p.name === 'notes__summarise')!;
    assert.deepEqual(notes.arguments?.map((a) => a.name), ['topic']);
    assert.match(notes.description!, /^Prompt "summarise" of agent notes, forwarded by Pro-Tool-Call\.\n\nSummarises a topic\.$/);
    const multi = prompts.find((p) => p.name === 'multi__summarise')!;
    assert.deepEqual(multi.arguments?.map((a) => a.name), ['topic', 'bridge_site']);
    assert.match(multi.arguments![1]!.description!, /eu, us/);
  });

  it('gets a prompt from the site named, or asks the user which site', async () => {
    const plain = await client.getPrompt({ name: 'notes__summarise', arguments: { topic: 'jira' } });
    assert.deepEqual(plain.messages, [{ role: 'user', content: { type: 'text', text: 'Summarise jira.' } }]);
    asked.length = 0;
    await client.getPrompt({ name: 'multi__summarise', arguments: { topic: 'x', bridge_site: 'eu' } });
    assert.equal(asked.length, 0);
    pick = 'us';
    const chosen = await client.getPrompt({ name: 'multi__summarise', arguments: { topic: 'x' } });
    assert.equal(asked.length, 1);
    assert.equal(chosen.messages.length, 1);
    await assert.rejects(client.getPrompt({ name: 'multi__summarise', arguments: { topic: 'x', bridge_site: 'stage' } }), /not offered on stage/);
    await assert.rejects(client.getPrompt({ name: 'quiet__summarise', arguments: {} }), /Unknown prompt/);
  });

  it('routes completions by prompt and resource, and completes the site argument itself', async () => {
    const values = async (params: Parameters<Client['complete']>[0]) => (await client.complete(params)).completion.values;
    assert.deepEqual(await values({ ref: { type: 'ref/prompt', name: 'notes__summarise' }, argument: { name: 'topic', value: 'j' } }), ['jira']);
    assert.deepEqual(
      await values({ ref: { type: 'ref/prompt', name: 'multi__summarise' }, argument: { name: 'topic', value: 'c' }, context: { arguments: { bridge_site: 'us' } } }),
      ['confluence'],
    );
    // Which site isn't known yet: nothing to complete rather than a question.
    assert.deepEqual(await values({ ref: { type: 'ref/prompt', name: 'multi__summarise' }, argument: { name: 'topic', value: 'c' } }), []);
    assert.deepEqual(await values({ ref: { type: 'ref/prompt', name: 'multi__summarise' }, argument: { name: 'bridge_site', value: 'e' } }), ['eu']);
    assert.deepEqual(await values({ ref: { type: 'ref/resource', uri: 'a2a-bridge://notes/_/notes://item/{id}' }, argument: { name: 'id', value: 'b' } }), ['beta']);
    assert.deepEqual(await values({ ref: { type: 'ref/resource', uri: 'a2a-bridge://quiet/_/notes://item/{id}' }, argument: { name: 'id', value: 'b' } }), []);
  });
});

describe('plain MCP mode without relay', () => {
  it('offers no resources beyond reading views, and no prompts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'a2a-resources-'));
    try {
      const config = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: dir });
      const profiles = parseProfiles({ agents: { quiet: { url: 'https://quiet.example.com/mcp', mcpMode: 'plain', auth: { type: 'none' } } } });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 't', version: '0' });
      await Promise.all([createServer(config, profiles, { plainStartup: false }).connect(serverTransport), client.connect(clientTransport)]);
      const caps = client.getServerCapabilities();
      // The SDK adds listChanged once handlers are installed; the bridge itself asks for nothing more.
      assert.equal(caps?.resources?.subscribe, undefined);
      assert.deepEqual((await client.listResources()).resources, []);
      assert.equal(caps?.prompts, undefined);
      assert.equal(caps?.completions, undefined);
      await client.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
