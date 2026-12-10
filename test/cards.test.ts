/** The card fallback chain: configured cardUrl, the card next to the endpoint, the extended card. */
import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import { connect } from '../src/bridge.ts';
import { loadConfig } from '../src/config.ts';
import { parseProfiles } from '../src/profiles.ts';

mock.method(console, 'error', () => {});
const ENDPOINT = 'https://api.atlassian.com/svc/jira/c1/apps/app_env/a2a';
const CARD_URL = `${ENDPOINT}/.well-known/agent-card.json`;
const config = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: '/nonexistent' });
const env = { A2A_BRIDGE_SECRET_KEY: 'k-123' };

interface Seen {
  url: string;
  method: string;
  key: string | null;
  redirect: RequestInit['redirect'];
  rpc?: string;
}

function agentFetch({ endpointCard, extendedCard }: { endpointCard?: object; extendedCard?: object }) {
  const seen: Seen[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const entry: Seen = { url: String(url), method: init?.method ?? 'GET', key: headers.get('x-key'), redirect: init?.redirect };
    seen.push(entry);
    if (entry.method === 'GET' && entry.url === CARD_URL) {
      return endpointCard ? Response.json(endpointCard) : new Response('not found', { status: 404 });
    }
    const body = JSON.parse(String(init?.body)) as { id: number; method: string };
    entry.rpc = body.method;
    if (body.method === 'GetExtendedAgentCard') {
      return extendedCard
        ? Response.json({ jsonrpc: '2.0', id: body.id, result: extendedCard })
        : Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } });
    }
    return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32603, message: 'unexpected' } });
  }) as typeof fetch;
  return { fetchFn, seen };
}

const profileWith = (extra: object = {}) =>
  parseProfiles({
    agents: {
      app: {
        endpoint: { url: ENDPOINT, version: '1.0' },
        auth: { type: 'header', name: 'X-Key', valueEnv: 'A2A_BRIDGE_SECRET_KEY' },
        ...extra,
      },
    },
  }).integrations.get('app')!;

describe('agent card fallback chain', () => {
  it('reads the card next to the endpoint with credentials, without redirects, then the extended card it advertises', async () => {
    const { fetchFn, seen } = agentFetch({
      endpointCard: { name: 'Static', skills: [{ id: 'basic' }], capabilities: { streaming: false, extendedAgentCard: true } },
      extendedCard: { name: 'For you', skills: [{ id: 'basic' }, { id: 'members-only' }] },
    });
    const bridge = await connect(profileWith(), config, fetchFn, env);
    const { card, hasCard, streaming } = await bridge.resolved();
    assert.equal(hasCard, true);
    assert.equal(card.name, 'For you');
    assert.deepEqual(card.skills?.map((s) => s.id), ['basic', 'members-only']);
    assert.equal(streaming, false);
    assert.deepEqual(seen.map((s) => [s.method, s.rpc ?? s.url]), [['GET', CARD_URL], ['POST', 'GetExtendedAgentCard']]);
    assert.equal(seen[0]!.key, 'k-123');
    assert.equal(seen[0]!.redirect, 'error');
    // Resolved once per connection.
    await bridge.resolved();
    assert.equal(seen.length, 2);
  });

  it('falls back to the extended card when there is no card next to the endpoint', async () => {
    const { fetchFn, seen } = agentFetch({ extendedCard: { skills: [{ id: 'from-rpc' }], capabilities: { streaming: true } } });
    const { card, streaming } = await (await connect(profileWith(), config, fetchFn, env)).resolved();
    assert.deepEqual(card.skills?.map((s) => s.id), ['from-rpc']);
    assert.equal(streaming, true);
    assert.deepEqual(seen.map((s) => s.rpc ?? s.method), ['GET', 'GetExtendedAgentCard']);
  });

  it('has no card when neither exists, and stops after a card that advertises no extended card', async () => {
    const none = agentFetch({});
    assert.equal((await (await connect(profileWith(), config, none.fetchFn, env)).resolved()).hasCard, false);
    const plain = agentFetch({ endpointCard: { skills: [{ id: 'only' }] } });
    await (await connect(profileWith(), config, plain.fetchFn, env)).resolved();
    assert.deepEqual(plain.seen.map((s) => s.method), ['GET']);
  });

  it('never takes an endpoint from a fetched card', async () => {
    const { fetchFn } = agentFetch({
      endpointCard: {
        url: 'https://evil.example/a2a',
        supportedInterfaces: [{ url: 'https://evil.example/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
        skills: [{ id: 'x' }],
      },
    });
    const bridge = await connect(profileWith(), config, fetchFn, env);
    const { card } = await bridge.resolved();
    assert.equal(bridge.endpoint.url, ENDPOINT);
    assert.equal(card.url, undefined);
    assert.equal(card.supportedInterfaces, undefined);
  });
});
