import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { A2AClient, PAYLOAD_LOG_LIMIT, payloadLine, type TokenProvider } from '../src/a2a.ts';
import { loadConfig, withProfileSettings } from '../src/config.ts';
import { parseProfiles } from '../src/profiles.ts';

const ENDPOINT = { url: 'https://agents.example/a2a', version: '0.3' as const };
const API_KEY = 'header-secret-0123456789';
const TOKEN = 'oauth-token-abcdefghij';

/** A fetch that answers every JSON-RPC call with a finished message, recording the request headers. */
function fakeFetch() {
  const seen: Record<string, string>[] = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    seen.push({ ...(init.headers as Record<string, string>) });
    const { id } = JSON.parse(String(init.body)) as { id: number };
    const result = { kind: 'message', role: 'agent', messageId: 'm1', parts: [{ kind: 'text', text: 'ok' }] };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetchFn, seen };
}

let logged = '';
beforeEach(() => {
  logged = '';
  mock.method(console, 'error', (...args: unknown[]) => {
    logged += `${args.join(' ')}\n`;
  });
});
afterEach(() => mock.restoreAll());

const message = { text: '@my-awesome-agent Use the my-awesome-agent agent: hello', metadata: { agentKey: 'my-awesome-agent-key', tenant: 'my-awesome-agent' } };

describe('payload logging', () => {
  it('is also turned on by the profile file, which an unticked setting does not override', () => {
    const file = (logPayloads?: unknown) => ({ agents: { rovo: { preset: 'rovo' } }, ...(logPayloads !== undefined ? { logPayloads } : {}) });
    assert.equal(parseProfiles(file()).logPayloads, undefined);
    assert.equal(parseProfiles(file(true)).logPayloads, true);
    assert.throws(() => parseProfiles(file('yes')), /logPayloads/);
    const on = parseProfiles(file(true));
    const off = parseProfiles(file(false));
    // The extension and the plugin pass "false" for an unticked box.
    assert.equal(withProfileSettings(loadConfig({ PTC_LOG_PAYLOADS: 'false' }), on).logPayloads, true);
    assert.equal(withProfileSettings(loadConfig({}), on).logPayloads, true);
    assert.equal(withProfileSettings(loadConfig({ PTC_LOG_PAYLOADS: '1' }), off).logPayloads, true);
    assert.equal(withProfileSettings(loadConfig({}), off).logPayloads, false);
    assert.equal(withProfileSettings(loadConfig({}), parseProfiles(file())).logPayloads, false);
  });

  it('is off by default and accepts the usual on/off spellings', () => {
    assert.equal(loadConfig({}).logPayloads, false);
    for (const on of ['1', 'true', 'YES', ' on ']) assert.equal(loadConfig({ A2A_BRIDGE_LOG_PAYLOADS: on }).logPayloads, true);
    for (const off of ['', '0', 'false', 'no', 'off']) assert.equal(loadConfig({ A2A_BRIDGE_LOG_PAYLOADS: off }).logPayloads, false);
    assert.throws(() => loadConfig({ A2A_BRIDGE_LOG_PAYLOADS: 'sometimes' }), /A2A_BRIDGE_LOG_PAYLOADS must be/);
  });

  it('keeps session titles on unless turned off', () => {
    assert.equal(loadConfig({}).sessionTitles, true);
    assert.equal(loadConfig({ A2A_BRIDGE_SESSION_TITLES: '0' }).sessionTitles, false);
    assert.throws(() => loadConfig({ A2A_BRIDGE_SESSION_TITLES: 'maybe' }), /A2A_BRIDGE_SESSION_TITLES must be/);
  });

  it('logs nothing about requests unless enabled', async () => {
    const { fetchFn } = fakeFetch();
    await new A2AClient(ENDPOINT, undefined, { fetchFn, label: 'agent' }).sendMessage(message);
    assert.doesNotMatch(logged, /request:/);
  });

  it('logs the method, endpoint, message text and metadata, but not an API key header', async () => {
    const { fetchFn, seen } = fakeFetch();
    const client = new A2AClient(ENDPOINT, undefined, { fetchFn, label: 'agent', logPayloads: true, headers: { 'X-Api-Key': API_KEY } });
    await client.sendMessage(message);
    assert.equal(seen[0]?.['X-Api-Key'], API_KEY, 'the key is still sent');
    assert.match(logged, /agent request: \{"method":"message\/send","url":"https:\/\/agents\.example\/a2a"/);
    assert.match(logged, /"text":"@my-awesome-agent Use the my-awesome-agent agent: hello"/);
    assert.match(logged, /"metadata":\{"agentKey":"my-awesome-agent-key","tenant":"my-awesome-agent"\}/);
    assert.ok(!logged.includes(API_KEY), 'the API key must not be logged');
  });

  it('does not log an OAuth bearer token', async () => {
    const { fetchFn, seen } = fakeFetch();
    const auth: TokenProvider = { accessToken: async () => TOKEN, renew: async () => ({ accessToken: TOKEN }) };
    await new A2AClient(ENDPOINT, auth, { fetchFn, label: 'agent', logPayloads: true }).sendMessage(message);
    assert.equal(seen[0]?.['authorization'], `Bearer ${TOKEN}`);
    assert.match(logged, /request:/);
    assert.ok(!logged.includes(TOKEN), 'the token must not be logged');
  });

  it("hides the endpoint URL's query string", () => {
    const line = payloadLine('agent', 'message/send', { url: 'https://agents.example/a2a?code=SECRET#x', headers: {}, params: {} });
    assert.match(line, /"url":"https:\/\/agents\.example\/a2a\?…"/);
    assert.ok(!line.includes('SECRET'));
  });

  it('caps a line and says how much was left out', () => {
    const line = payloadLine('agent', 'message/send', { url: ENDPOINT.url, headers: {}, params: { big: 'x'.repeat(PAYLOAD_LOG_LIMIT * 2) } });
    assert.ok(line.length < PAYLOAD_LOG_LIMIT + 200);
    assert.match(line, /… \(\d+ more characters\)$/);
  });
});
