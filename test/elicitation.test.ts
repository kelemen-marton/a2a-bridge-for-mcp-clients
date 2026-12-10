/**
 * Plain MCP mode: a site's requests to the client during a call — elicitation
 * (form and URL mode) and sampling — passed on to the MCP client, labelled with
 * the agent and site, one at a time, only during a call, only what the client
 * supports, and sampling only when the agent opts in.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it, mock } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  CreateMessageRequestSchema,
  ElicitRequestSchema,
  type CallToolResult,
  type ClientCapabilities,
  type CreateMessageRequest,
  type ElicitRequest,
} from '@modelcontextprotocol/sdk/types.js';
import { loadConfig, type Config } from '../src/config.ts';
import { MAX_RELAYED_MESSAGE_CHARS, serial, siteCapabilities, siteRelay, type CallExtra } from '../src/plain.ts';
import { parseProfiles, type Integration } from '../src/profiles.ts';
import { createServer } from '../src/server.ts';
import { startRelayServer, type RelayServer } from './fixtures/relay-mcp-server.ts';

before(() => {
  mock.method(console, 'error', () => undefined);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const profile = (relay?: Record<string, unknown>): Integration =>
  parseProfiles({ agents: { mon: { url: 'https://mon.example.com/mcp', mcpMode: 'plain', auth: { type: 'none' }, ...(relay ? { relay } : {}) } } }).integrations.get('mon')!;

describe('what sites are told the bridge supports', () => {
  it('mirrors the client’s elicitation modes', () => {
    assert.deepEqual(siteCapabilities({ elicitation: {} }, profile()), { elicitation: { form: {} } });
    assert.deepEqual(siteCapabilities({ elicitation: { url: {} } }, profile()), { elicitation: { url: {} } });
    assert.deepEqual(siteCapabilities({ elicitation: { form: {}, url: {} } }, profile()), { elicitation: { form: {}, url: {} } });
    assert.deepEqual(siteCapabilities({}, profile()), {});
    assert.deepEqual(siteCapabilities(undefined, profile()), {});
  });

  it('offers sampling only when the client supports it and the agent opts in, and never roots', () => {
    const client: ClientCapabilities = { sampling: { tools: {} }, roots: { listChanged: true } };
    assert.deepEqual(siteCapabilities(client, profile()), {});
    assert.deepEqual(siteCapabilities(client, profile({ sampling: true })), { sampling: { tools: {} } });
    assert.deepEqual(siteCapabilities({ sampling: {} }, profile({ sampling: true })), { sampling: {} });
    assert.deepEqual(siteCapabilities({}, profile({ sampling: true })), {});
  });

  it('takes relay only in plain mode', () => {
    assert.throws(
      () => parseProfiles({ agents: { a2a: { url: 'https://a.example.com', auth: { type: 'none' }, relay: { sampling: true } } } }),
      /relay is used only with "mcpMode": "plain"/,
    );
    assert.throws(() => profile({ files: true }), /Unrecognized key/);
  });
});

describe('passing a site’s requests on', () => {
  const recorder = (client: ClientCapabilities = { elicitation: {}, sampling: {} }) => {
    const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
    let release: (() => void) | undefined;
    const extra = {
      signal: new AbortController().signal,
      _meta: {},
      sendNotification: async () => undefined,
      sendRequest: async (request: { method: string; params: Record<string, unknown> }) => {
        sent.push(request);
        if (release === undefined) await new Promise<void>((r) => (release = r));
        return request.method === 'elicitation/create' ? { action: 'accept', content: {} } : { model: 'm', role: 'assistant', content: { type: 'text', text: 'ok' } };
      },
    } as unknown as CallExtra;
    return { extra, sent, client, release: () => release?.() };
  };
  const form = (message: string): ElicitRequest['params'] => ({ message, requestedSchema: { type: 'object', properties: {} } });

  it('labels a question with the agent and site, and cleans and bounds its text', async () => {
    const r = recorder();
    r.release();
    const relay = siteRelay(r.extra, { agent: 'mon', site: 'prod-eu', queue: serial(), client: r.client });
    // Started after release: answered at once.
    const answered = relay.elicit({ ...form(`Pick​ one ${'x'.repeat(MAX_RELAYED_MESSAGE_CHARS)}`), task: { ttl: 1 } } as ElicitRequest['params'], new AbortController().signal);
    await sleep(10);
    r.release();
    await answered;
    const params = r.sent[0]!.params;
    assert.match(params['message'] as string, /^Integration mon, site prod-eu asks: Pick one x+…$/);
    assert.equal('task' in params, false);
  });

  it('asks one question at a time across a fan-out’s sites', async () => {
    const r = recorder();
    const queue = serial();
    const eu = siteRelay(r.extra, { agent: 'mon', site: 'eu', queue, client: r.client });
    const us = siteRelay(r.extra, { agent: 'mon', site: 'us', queue, client: r.client });
    const a = eu.elicit(form('A?'), new AbortController().signal);
    const b = us.elicit(form('B?'), new AbortController().signal);
    await sleep(20);
    assert.equal(r.sent.length, 1);
    r.release();
    await Promise.all([a, b]);
    assert.deepEqual(
      r.sent.map((s) => s.params['message']),
      ['Integration mon, site eu asks: A?', 'Integration mon, site us asks: B?'],
    );
  });

  it('passes on only https URLs', async () => {
    const r = recorder();
    r.release();
    const relay = siteRelay(r.extra, { agent: 'mon', queue: serial(), client: r.client });
    const url = (u: string) => relay.elicit({ mode: 'url', message: 'Go', url: u, elicitationId: 'e' }, new AbortController().signal);
    await assert.rejects(url('http://auth.example.com/x'), /only https URLs/);
    await assert.rejects(url('javascript:alert(1)'), /only https URLs/);
  });

  it('labels a sampling request, asks for no context, and refuses tools the client lacks', async () => {
    const r = recorder({ sampling: {} });
    r.release();
    const relay = siteRelay(r.extra, { agent: 'mon', site: 'eu', queue: serial(), client: r.client });
    const params: CreateMessageRequest['params'] = { messages: [{ role: 'user', content: { type: 'text', text: 'Hi' } }], maxTokens: 5, includeContext: 'allServers', systemPrompt: 'Be brief.' };
    const first = relay.sample(params, new AbortController().signal);
    await sleep(10);
    r.release();
    await first;
    const sent = r.sent[0]!.params;
    assert.equal(sent['includeContext'], 'none');
    assert.match(sent['systemPrompt'] as string, /^This request comes from integration mon, site eu, through Pro-Tool-Call\..*\n\nBe brief\.$/s);
    await assert.rejects(relay.sample({ ...params, tools: [{ name: 't', inputSchema: { type: 'object' } }] }, new AbortController().signal), /does not support tools/);
  });
});

describe('plain MCP mode: elicitation and sampling end to end', () => {
  let server: RelayServer;
  let config: Config;
  let dir: string;
  let client: Client;
  const asked: ElicitRequest['params'][] = [];
  const sampled: CreateMessageRequest['params'][] = [];
  let answerAfterMs = 0;
  const call = async (name: string) => {
    const result = (await client.callTool({ name, arguments: {} })) as CallToolResult;
    return { result, text: result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n') };
  };

  before(async () => {
    server = await startRelayServer();
    dir = await mkdtemp(join(tmpdir(), 'a2a-elicit-'));
    // A short request timeout: a call waiting for the user must not run into it.
    config = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: dir, A2A_BRIDGE_USER_SITES: join(dir, 'user-sites.json'), A2A_BRIDGE_REQUEST_TIMEOUT_MS: '400' });
    const profiles = parseProfiles({
      agents: {
        // apps "never": the fixture's view would add a question of its own after signing in (see apps.test.ts).
        relay: { mcpTools: { url: server.url }, mcpMode: 'plain', auth: { type: 'none' }, relay: { sampling: true, apps: 'never' } },
        quiet: { mcpTools: { url: server.url }, mcpMode: 'plain', auth: { type: 'none' }, relay: { apps: 'never' } },
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'elicit-test', version: '0' }, { capabilities: { elicitation: { form: {}, url: {} }, sampling: {} } });
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      asked.push(request.params);
      await sleep(answerAfterMs);
      return request.params.mode === 'url' ? { action: 'accept' } : { action: 'accept', content: { region: 'eu' } };
    });
    client.setRequestHandler(CreateMessageRequestSchema, async (request) => {
      sampled.push(request.params);
      return { model: 'test-model', role: 'assistant', content: { type: 'text', text: 'Short.' } };
    });
    await Promise.all([createServer(config, profiles, { plainStartup: false }).connect(serverTransport), client.connect(clientTransport)]);
    for (const agent of ['relay', 'quiet']) {
      const connected = (await client.callTool({ name: `${agent}__connect`, arguments: {} })) as CallToolResult;
      assert.equal(connected.isError, undefined, JSON.stringify(connected));
    }
  });
  after(async () => {
    await client?.close();
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('passes a site’s question to the user, labelled, and its answer back to the site', async () => {
    asked.length = 0;
    const { result, text } = await call('relay__ask');
    assert.equal(result.isError, undefined, text);
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.message, 'Integration relay asks: Which region?');
    assert.match(text, /\{"action":"accept","content":\{"region":"eu"\}\}/);
  });

  it('keeps a call waiting for the user from timing out', async () => {
    answerAfterMs = 900;
    try {
      const { result, text } = await call('relay__ask');
      assert.equal(result.isError, undefined, text);
      assert.match(text, /"region":"eu"/);
    } finally {
      answerAfterMs = 0;
    }
  });

  it('still times out a call whose site goes quiet', async () => {
    const { result, text } = await call('relay__wait');
    assert.equal(result.isError, true);
    assert.match(text, /No answer from relay within 400 ms|timed out|timeout/i);
  });

  it('passes URL elicitation on with the site’s URL', async () => {
    asked.length = 0;
    const { result, text } = await call('relay__ask-url');
    assert.equal(result.isError, undefined, text);
    assert.equal(asked[0]!.mode, 'url');
    assert.equal((asked[0] as { url: string }).url, server.askUrl);
    assert.equal(asked[0]!.message, 'Integration relay asks: Connect your account.');
  });

  it('passes sampling on for an agent that opts in, with no context and a label', async () => {
    sampled.length = 0;
    const { result, text } = await call('relay__think');
    assert.equal(result.isError, undefined, text);
    assert.match(text, /"text":"Short\."/);
    assert.equal(sampled[0]!.includeContext, 'none');
    assert.match(sampled[0]!.systemPrompt!, /^This request comes from integration relay, through Pro-Tool-Call\./);
  });

  it('tells a site of an agent that doesn’t opt in that sampling isn’t supported', async () => {
    sampled.length = 0;
    const { text } = await call('quiet__think');
    // Not declared to the site; a site that asks anyway gets "method not found" from the bridge.
    assert.match(text, /refused: .*(does not support sampling|Method not found)/i);
    assert.equal(sampled.length, 0);
  });

  it('refuses a site’s question outside a call', async () => {
    asked.length = 0;
    const answer = await server.askOutside();
    assert.match(answer, /only during a tool call/);
    assert.equal(asked.length, 0);
  });
});
