/** Regression tests for the findings of the pre-release security review (2026-11-30). */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it, mock } from 'node:test';
import { planRoute, resolveAddressing } from '../src/addressing.ts';
import { connect } from '../src/bridge.ts';
import { loadConfig } from '../src/config.ts';
import { OAuthSession, signInPrompt, SignInRequiredError, startCallbackServer, withoutSignIn } from '../src/oauth.ts';
import { parseProfiles } from '../src/profiles.ts';
import { AuthStore } from '../src/store.ts';

mock.method(console, 'error', () => {});
const dirs: string[] = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});
const AS = { issuer: 'https://as.example', authorizationEndpoint: 'https://as.example/authorize', tokenEndpoint: 'https://as.example/token', scopes: [] };

describe('no sign-in from background work', () => {
  it('fails instead of opening a browser when only an expired token without refresh exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'a2a-nosignin-'));
    dirs.push(dir);
    const store = new AuthStore(join(dir, 'a.json'));
    await store.save({ issuer: AS.issuer, tokenEndpoint: AS.tokenEndpoint, endpoint: 'https://a.example/a2a', client: { clientId: 'c', redirectUri: 'http://127.0.0.1:1/callback' }, tokens: { accessToken: 'old', expiresAt: 1 } });
    let opened = false;
    const session = new OAuthSession(AS, { store, endpoint: 'https://a.example/a2a', callbackPort: 0, loginTimeoutMs: 1_000, openBrowser: () => (opened = true) });
    await assert.rejects(withoutSignIn(() => session.accessToken()), SignInRequiredError);
    assert.equal(opened, false);
  });
});

describe('card chain failures', () => {
  it('passes on failures other than "no such card" and does not cache them', async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      throw Object.assign(new Error('certificate has expired'), { name: 'Error' });
    }) as typeof fetch;
    const profile = parseProfiles({
      agents: { app: { endpoint: { url: 'https://api.example/a2a', version: '1.0' }, auth: { type: 'header', name: 'X-Key', valueEnv: 'A2A_BRIDGE_SECRET_K' } } },
    }).integrations.get('app')!;
    const bridge = await connect(profile, loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: '/nonexistent' }), fetchFn, { A2A_BRIDGE_SECRET_K: 'k' });
    await assert.rejects(bridge.resolved(), /certificate has expired/);
    await assert.rejects(bridge.resolved(), /certificate has expired/);
    assert.equal(calls, 2, 'tried again: not cached as "no card"');
  });
});

describe('localhost callback', () => {
  it('refuses when another process holds the IPv6 loopback port', async (t) => {
    const squatter = createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        squatter.once('error', reject);
        squatter.listen(0, '::1', resolve);
      });
    } catch {
      t.skip('no IPv6 loopback here');
      return;
    }
    const { port } = squatter.address() as AddressInfo;
    try {
      await assert.rejects(startCallbackServer(port, 's', 1_000, undefined, { host: 'localhost' }), /Cannot listen on \[::1\]/);
    } finally {
      squatter.close();
    }
  });
});

describe('configured tenants with fetched cards', () => {
  it('still route by the configured tenant when the card lists no interfaces', () => {
    const profiles = parseProfiles({ agents: { app: { endpoint: { url: 'https://api.example/a2a', version: '1.0' }, targets: { billing: { tenant: 'bill' } } } } });
    const plan = planRoute(resolveAddressing(profiles, '/billing hi'), {
      card: { skills: [{ id: 'x' }] },
      endpoint: { url: 'https://api.example/a2a', version: '1.0' },
    });
    assert.equal(plan.route, 'tenant');
    assert.deepEqual(plan.routing, { tenant: 'bill' });
  });
});

describe('paste mode timeout', () => {
  it('closes the terminal prompt when the sign-in times out', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'a2a-paste-'));
    dirs.push(dir);
    let aborted = false;
    signInPrompt.paste = (_question, signal) =>
      new Promise<string>((_, reject) => {
        signal.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
      });
    try {
      const session = new OAuthSession(AS, {
        store: new AuthStore(join(dir, 'a.json')),
        endpoint: 'https://a.example/a2a',
        callbackPort: 0,
        loginTimeoutMs: 50,
        staticClient: { clientId: 'c' },
        redirectUri: 'https://me.example/cb',
        openBrowser: () => {},
      });
      await assert.rejects(session.login(), /Timed out waiting for the browser sign-in/);
      assert.equal(aborted, true);
    } finally {
      delete signInPrompt.paste;
    }
  });
});
