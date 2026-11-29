import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { OAuthSession, type AuthServer } from '../src/oauth.ts';
import { AuthStore } from '../src/store.ts';

describe('dynamic client registration', () => {
  it('registers a public client under the product display name', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'a2a-dcr-'));
    try {
      const as: AuthServer = {
        issuer: 'https://as.example/t',
        authorizationEndpoint: 'https://as.example/authorize',
        tokenEndpoint: 'https://as.example/token',
        registrationEndpoint: 'https://as.example/register',
        scopes: ['read:me', 'offline_access'],
      };
      let registration: Record<string, unknown> | undefined;
      const fetchFn = (async (_url: unknown, init?: RequestInit) => {
        registration = JSON.parse(String(init?.body));
        return Response.json({ client_id: 'new-client' });
      }) as typeof fetch;
      const session = new OAuthSession(as, {
        store: new AuthStore(join(dir, 'agent.json')),
        endpoint: 'https://a2a.example/v1',
        callbackPort: 0,
        loginTimeoutMs: 5_000,
        fetchFn,
        openBrowser: () => {
          throw new Error('stop before the browser');
        },
      });
      await assert.rejects(session.login(), /stop before the browser/);
      assert.equal(registration?.['client_name'], 'A2A Bridge for MCP Clients');
      assert.equal(registration?.['token_endpoint_auth_method'], 'none');
      assert.deepEqual(registration?.['grant_types'], ['authorization_code', 'refresh_token']);
      assert.equal(registration?.['scope'], 'read:me offline_access');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
