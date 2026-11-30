/**
 * End to end over OAuth: a real MCP client calls the bridge, which discovers
 * a mock authorization server (RFC 9728/8414), registers a client (RFC 7591),
 * signs in with PKCE through a scripted "browser", and calls an agent that
 * only accepts that server's tokens. Then refresh, rotation and re-login.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it, mock } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { credentialsFile, loadConfig, type Config } from '../src/config.ts';
import { browser, signInPrompt } from '../src/oauth.ts';
import { parseProfiles } from '../src/profiles.ts';
import { createServer } from '../src/server.ts';
import { EXTENDED_SKILL, startTestAgent, type TestAgent } from './fixtures/a2a-test-agent.ts';
import { startMockAuthServer, type MockAuthServer } from './fixtures/mock-auth-server.ts';

let as: MockAuthServer;
let agent: TestAgent;
let client: Client;
let config: Config;
let dir: string;
const opened: string[] = [];
/** A promise with its resolve function (the built-in helper is not in the project's TS lib). */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
let landedOn = deferred<string>();
const realOpen = browser.open;

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

before(async () => {
  as = await startMockAuthServer();
  agent = await startTestAgent({ oauth: { issuer: as.issuer, isValid: (t) => as.isValid(t) } });
  dir = await mkdtemp(join(tmpdir(), 'a2a-oauth-e2e-'));
  mock.method(console, 'error', () => {});
  // The "browser": follow the authorization redirect back to the bridge's loopback callback.
  // For an https callback it only records where the browser was sent (the page need not exist).
  browser.open = (url: string) => {
    opened.push(url);
    void (async () => {
      const res = await fetch(url, { redirect: 'manual' });
      const location = res.headers.get('location')!;
      if (location.startsWith('https://callback.example/')) landedOn.resolve(location);
      else await fetch(location);
    })();
  };
  config = loadConfig({
    A2A_BRIDGE_CREDENTIALS_DIR: dir,
    A2A_BRIDGE_CALLBACK_PORT: String(await freePort()),
    A2A_BRIDGE_LOGIN_TIMEOUT_MS: '10000',
  });
  const profiles = parseProfiles({
    agents: {
      secure: { endpoint: { url: agent.oauthUrl, version: '1.0' }, auth: { type: 'oauth', scopes: ['agent'] } },
      // A provider that only accepts an https callback: paste mode.
      pasted: {
        endpoint: { url: agent.oauthUrl, version: '1.0' },
        auth: { type: 'oauth', scopes: ['agent'], redirectUri: 'https://callback.example/a2a-bridge' },
      },
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'e2e', version: '0' });
  await Promise.all([createServer(config, profiles).connect(serverTransport), client.connect(clientTransport)]);
});

after(async () => {
  browser.open = realOpen;
  await client?.close();
  await agent?.close();
  await as?.close();
  await rm(dir, { recursive: true, force: true });
  mock.restoreAll();
});

async function ask(message: string): Promise<{ isError: boolean; text: string }> {
  const result = (await client.callTool({ name: 'ask_agent', arguments: { message } })) as CallToolResult;
  return { isError: result.isError === true, text: result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n') };
}

const saved = async () => JSON.parse(await readFile(credentialsFile(config, 'secure'), 'utf8')) as { tokens?: { refreshToken?: string } };

describe('OAuth end to end', () => {
  it('discovers, registers, signs in with PKCE and answers on the first call', async () => {
    const reply = await ask('hello');
    assert.equal(reply.isError, false, reply.text);
    assert.match(reply.text, /Echo: hello/);
    assert.deepEqual(as.counts, { registrations: 1, authorizations: 1, codeExchanges: 1, refreshes: 0, refreshReuse: 0 });
    const authorize = new URL(opened[0]!);
    assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(authorize.searchParams.get('resource'), agent.oauthUrl);
    assert.ok((await saved()).tokens?.refreshToken);
  });

  it('reuses the saved token without signing in again', async () => {
    assert.match((await ask('again')).text, /Echo: again/);
    assert.equal(as.counts.authorizations, 1);
    assert.equal(as.counts.refreshes, 0);
  });

  it('refreshes (and rotates) when the agent rejects an expired token', async () => {
    const before = (await saved()).tokens?.refreshToken;
    as.expireAccessTokens();
    assert.match((await ask('after expiry')).text, /Echo: after expiry/);
    assert.equal(as.counts.refreshes, 1);
    assert.equal(as.counts.authorizations, 1, 'no new browser sign-in');
    assert.notEqual((await saved()).tokens?.refreshToken, before, 'the rotated refresh token is saved');
  });

  it('reads the card behind the token, then the extended card it advertises (no public card)', async () => {
    const result = (await client.callTool({ name: 'get_agent_skills', arguments: {} })) as CallToolResult;
    const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
    assert.match(text, new RegExp(`- ${EXTENDED_SKILL} \\(Members only\\)`));
    assert.match(text, /skills: 3/);
    assert.equal(agent.oauthCardFetches(), 1, 'the card next to the endpoint, fetched once with the token');
    // The extended card says no streaming; the profile left streaming unset, so the ask polls and still answers.
    assert.match((await ask('polled')).text, /Echo: polled/);
  });

  it('signs in again when access was revoked, reusing the registered client', async () => {
    as.revokeAll();
    assert.match((await ask('after revocation')).text, /Echo: after revocation/);
    assert.equal(as.counts.authorizations, 2);
    assert.equal(as.counts.registrations, 1);
    assert.equal(as.counts.refreshReuse, 0, 'a used refresh token is never sent again');
  });
});

describe('OAuth with an https callback (paste mode)', () => {
  it('refuses in a chat, where nobody can paste the address', async () => {
    delete signInPrompt.paste;
    const reply = (await client.callTool({ name: 'ask_agent', arguments: { agent: 'pasted', message: 'hi' } })) as CallToolResult;
    assert.equal(reply.isError, true);
    assert.match(JSON.stringify(reply.content), /signs in through https:\/\/callback\.example\/a2a-bridge, which needs a terminal/);
  });

  it('signs in with the address pasted from the browser, checking it', async () => {
    const questions: string[] = [];
    landedOn = deferred<string>();
    let attempt = 0;
    signInPrompt.paste = async (question) => {
      questions.push(question);
      const address = await landedOn.promise;
      // First a wrong address (another sign-in's state), then the right one.
      if (attempt++ === 0) return address.replace(/state=[^&]+/, 'state=forged');
      return address;
    };
    const failed = (await client.callTool({ name: 'ask_agent', arguments: { agent: 'pasted', message: 'hi' } })) as CallToolResult;
    assert.match(JSON.stringify(failed.content), /belongs to another sign-in attempt/);
    landedOn = deferred<string>();
    const ok = (await client.callTool({ name: 'ask_agent', arguments: { agent: 'pasted', message: 'pasted hello' } })) as CallToolResult;
    assert.match(JSON.stringify(ok.content), /Echo: pasted hello/);
    assert.equal(questions.length, 2);
    assert.match(questions[0]!, /paste the full address your browser was sent to/);
    delete signInPrompt.paste;
  });
});
