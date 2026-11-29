import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  authServerMetadataUrls,
  buildAuthorizeUrl,
  codeChallenge,
  createPkce,
  discoverAuthServer,
  isExpired,
  protectedResourceMetadataUrl,
  startCallbackServer,
  toTokenSet,
  type AuthServer,
} from '../src/oauth.ts';
import { AuthStore } from '../src/store.ts';

describe('PKCE', () => {
  it('matches the RFC 7636 appendix B test vector', () => {
    assert.equal(
      codeChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'),
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });

  it('creates 43-char base64url verifiers with a matching S256 challenge', () => {
    const a = createPkce();
    const b = createPkce();
    assert.match(a.verifier, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(a.challenge, codeChallenge(a.verifier));
    assert.equal(a.method, 'S256');
    assert.notEqual(a.verifier, b.verifier);
  });
});

describe('discovery URLs', () => {
  it('inserts the RFC 9728 well-known segment before the resource path', () => {
    assert.equal(
      protectedResourceMetadataUrl('https://a2a.atlassian.com/v1/rovo'),
      'https://a2a.atlassian.com/.well-known/oauth-protected-resource/v1/rovo',
    );
    assert.equal(
      protectedResourceMetadataUrl('https://a2a.example/'),
      'https://a2a.example/.well-known/oauth-protected-resource',
    );
  });

  it('lists RFC 8414 first, then the appended and OIDC variants', () => {
    assert.deepEqual(authServerMetadataUrls('https://auth.atlassian.com/rIh7'), [
      'https://auth.atlassian.com/.well-known/oauth-authorization-server/rIh7',
      'https://auth.atlassian.com/rIh7/.well-known/oauth-authorization-server',
      'https://auth.atlassian.com/rIh7/.well-known/openid-configuration',
    ]);
    assert.deepEqual(authServerMetadataUrls('https://as.example'), [
      'https://as.example/.well-known/oauth-authorization-server',
      'https://as.example/.well-known/openid-configuration',
    ]);
  });
});

/** Serves canned JSON by URL; anything else is a 404. */
function fakeFetch(routes: Record<string, unknown>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    return url in routes ? Response.json(routes[url]) : new Response('not found', { status: 404 });
  }) as typeof fetch;
}

describe('discoverAuthServer', () => {
  const hints = {
    authorizationEndpoint: 'https://card/authorize',
    tokenEndpoint: 'https://card/token',
    registrationEndpoint: 'https://card/register',
    scopes: ['full_access:chat:rovo'],
  };

  it('follows RFC 9728 then RFC 8414 metadata', async () => {
    const as = await discoverAuthServer(
      'https://a2a.example/v1/rovo',
      hints,
      fakeFetch({
        'https://a2a.example/.well-known/oauth-protected-resource/v1/rovo': {
          resource: 'https://a2a.example',
          authorization_servers: ['https://as.example/tenant'],
        },
        'https://as.example/tenant/.well-known/oauth-authorization-server': {
          issuer: 'https://as.example/tenant',
          authorization_endpoint: 'https://as.example/authorize',
          token_endpoint: 'https://as.example/token',
          registration_endpoint: 'https://as.example/tenant/register',
          code_challenge_methods_supported: ['S256'],
        },
      }),
    );
    assert.deepEqual(as, {
      issuer: 'https://as.example/tenant',
      authorizationEndpoint: 'https://as.example/authorize',
      tokenEndpoint: 'https://as.example/token',
      registrationEndpoint: 'https://as.example/tenant/register',
      resource: 'https://a2a.example',
      scopes: ['full_access:chat:rovo'],
    });
  });

  it('falls back to the card when discovery is unavailable', async () => {
    const as = await discoverAuthServer('https://a2a.example/v1/rovo', hints, fakeFetch({}), ['custom']);
    assert.equal(as.authorizationEndpoint, 'https://card/authorize');
    assert.equal(as.tokenEndpoint, 'https://card/token');
    assert.equal(as.registrationEndpoint, 'https://card/register');
    assert.equal(as.issuer, 'https://card');
    assert.equal(as.resource, undefined);
    assert.deepEqual(as.scopes, ['custom']);
  });

  it('refuses servers without S256 PKCE', async () => {
    await assert.rejects(
      discoverAuthServer(
        'https://a2a.example/r',
        hints,
        fakeFetch({
          'https://a2a.example/.well-known/oauth-protected-resource/r': { authorization_servers: ['https://as.example'] },
          'https://as.example/.well-known/oauth-authorization-server': { issuer: 'https://as.example', code_challenge_methods_supported: ['plain'] },
        }),
      ),
      /S256/,
    );
  });

  it('refuses metadata that does not state its issuer (RFC 8414 mix-up defence)', async () => {
    await assert.rejects(
      discoverAuthServer(
        'https://a2a.example/r',
        hints,
        fakeFetch({
          'https://a2a.example/.well-known/oauth-protected-resource/r': { authorization_servers: ['https://as.example'] },
          'https://as.example/.well-known/oauth-authorization-server': {
            authorization_endpoint: 'https://as.example/authorize',
            token_endpoint: 'https://as.example/token',
          },
        }),
      ),
      /does not state its issuer/,
    );
  });

  it('refuses discovered cleartext loopback endpoints for an HTTPS agent', async () => {
    await assert.rejects(
      discoverAuthServer(
        'https://a2a.example/r',
        hints,
        fakeFetch({
          'https://a2a.example/.well-known/oauth-protected-resource/r': { authorization_servers: ['https://as.example'] },
          'https://as.example/.well-known/oauth-authorization-server': {
            issuer: 'https://as.example',
            authorization_endpoint: 'https://as.example/authorize',
            token_endpoint: 'http://127.0.0.1:9999/token',
          },
        }),
      ),
      /Token endpoint must use https/,
    );
    await assert.rejects(
      discoverAuthServer(
        'https://a2a.example/r',
        hints,
        fakeFetch({ 'https://a2a.example/.well-known/oauth-protected-resource/r': { authorization_servers: ['http://127.0.0.1:9999'] } }),
      ),
      /Authorization server must use https/,
    );
  });
});

describe('buildAuthorizeUrl', () => {
  it('includes PKCE, state, scopes and the resource indicator', () => {
    const as: AuthServer = {
      issuer: 'https://as',
      authorizationEndpoint: 'https://as.example/authorize?existing=1',
      tokenEndpoint: 'https://as.example/token',
      resource: 'https://a2a.example',
      scopes: ['read:me', 'full_access:chat:rovo'],
    };
    const url = new URL(
      buildAuthorizeUrl(
        as,
        { clientId: 'cid', redirectUri: 'http://127.0.0.1:33418/callback' },
        { verifier: 'v', challenge: 'c', method: 'S256' },
        'st',
      ),
    );
    const p = url.searchParams;
    assert.equal(url.origin + url.pathname, 'https://as.example/authorize');
    assert.equal(p.get('existing'), '1');
    assert.equal(p.get('response_type'), 'code');
    assert.equal(p.get('client_id'), 'cid');
    assert.equal(p.get('redirect_uri'), 'http://127.0.0.1:33418/callback');
    assert.equal(p.get('scope'), 'read:me full_access:chat:rovo');
    assert.equal(p.get('state'), 'st');
    assert.equal(p.get('code_challenge'), 'c');
    assert.equal(p.get('code_challenge_method'), 'S256');
    assert.equal(p.get('resource'), 'https://a2a.example');
    assert.equal(p.has('code_verifier'), false);
    assert.equal(p.has('prompt'), false, 'no prompt unless a profile asks for it');
  });

  it('adds profile parameters but never lets them replace protocol parameters', () => {
    const as: AuthServer = {
      issuer: 'https://as',
      authorizationEndpoint: 'https://as.example/authorize',
      tokenEndpoint: 'https://as.example/token',
      scopes: ['s'],
    };
    const url = new URL(
      buildAuthorizeUrl(
        as,
        { clientId: 'cid', redirectUri: 'http://127.0.0.1:1/callback' },
        { verifier: 'v', challenge: 'c', method: 'S256' },
        'st',
        { prompt: 'consent', state: 'forged', redirect_uri: 'https://evil.example' },
      ),
    );
    assert.equal(url.searchParams.get('prompt'), 'consent');
    assert.equal(url.searchParams.get('state'), 'st');
    assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:1/callback');
  });
});

describe('tokens', () => {
  it('converts a token response and computes the expiry', () => {
    assert.deepEqual(toTokenSet({ access_token: 'a', refresh_token: 'r', expires_in: 3600, scope: 's' }, 1_000), {
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: 3_601_000,
      scope: 's',
    });
  });

  it('keeps the previous refresh token when the server does not rotate it', () => {
    assert.equal(toTokenSet({ access_token: 'a' }, 0, 'old').refreshToken, 'old');
  });

  it('rejects responses without an access token', () => {
    assert.throws(() => toTokenSet({ error: 'invalid_grant' }), /invalid_grant/);
  });

  it('treats tokens as expired one minute early', () => {
    assert.equal(isExpired({ accessToken: 'a', expiresAt: 100_000 }, 30_000), false);
    assert.equal(isExpired({ accessToken: 'a', expiresAt: 100_000 }, 40_000), true);
    assert.equal(isExpired({ accessToken: 'a' }, Number.MAX_SAFE_INTEGER), false);
  });
});

describe('loopback callback', () => {
  it('resolves with the code once the state matches, ignoring stray requests', async () => {
    const cb = await startCallbackServer(0, 'expected', 5_000);
    try {
      assert.match(cb.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      assert.equal((await fetch(`${cb.redirectUri}?code=x&state=wrong`)).status, 404);
      const res = await fetch(`${cb.redirectUri}?code=the-code&state=expected`);
      assert.equal(res.status, 200);
      assert.equal(await cb.code, 'the-code');
    } finally {
      cb.close();
    }
  });

  it('rejects when the authorization server reports an error', async () => {
    const cb = await startCallbackServer(0, 's', 5_000);
    const res = await fetch(`${cb.redirectUri}?error=access_denied&error_description=nope&state=s`);
    assert.equal(res.status, 400);
    await assert.rejects(cb.code, /access_denied nope/);
  });

  it('times out', async () => {
    const cb = await startCallbackServer(0, 's', 20);
    await assert.rejects(cb.code, /Timed out/);
  });
});

describe('AuthStore', () => {
  it('round-trips auth state in a 0600 file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rovo-a2a-'));
    try {
      const store = new AuthStore(join(dir, 'nested', 'auth.json'));
      assert.equal(await store.load(), undefined);
      const auth = { issuer: 'i', client: { clientId: 'c', redirectUri: 'r' }, tokens: { accessToken: 'a' } };
      await store.save(auth);
      assert.deepEqual(await store.load(), auth);
      if (process.platform !== 'win32') {
        assert.equal((await stat(store.file)).mode & 0o777, 0o600);
        assert.equal((await stat(join(dir, 'nested'))).mode & 0o777, 0o700);
      }
      assert.match(await readFile(store.file, 'utf8'), /"clientId": "c"/);
      await store.clear();
      assert.equal(await store.load(), undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
