import assert from 'node:assert/strict';
import { request } from 'node:http';
import { describe, it } from 'node:test';
import { isLoopbackRedirect, readAuthorizationResponse, startCallbackServer } from '../src/oauth.ts';
import { parseProfiles } from '../src/profiles.ts';

/** GET over a specific loopback address (fetch would pick one for "localhost" itself). */
function get(address: string, port: number, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: address, port, path, method: 'GET' }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('callback URLs', () => {
  it('tells loopback callbacks from the rest', () => {
    assert.equal(isLoopbackRedirect('http://127.0.0.1:33418/callback'), true);
    assert.equal(isLoopbackRedirect('http://localhost:8080/cb'), true);
    assert.equal(isLoopbackRedirect('http://[::1]:8080/cb'), true);
    assert.equal(isLoopbackRedirect('https://example.com/cb'), false);
    assert.equal(isLoopbackRedirect('http://example.com/cb'), false);
  });

  it('accepts loopback with a port, or https, in profiles', () => {
    const profile = (redirectUri: string) => ({
      agents: { a: { endpoint: { url: 'https://a.example/a2a', version: '1.0' }, auth: { type: 'oauth', redirectUri } } },
    });
    for (const ok of ['http://127.0.0.1:33418/callback', 'http://localhost:8080/oauth/cb', 'http://[::1]:9000/cb', 'https://me.example/a2a-bridge']) {
      assert.doesNotThrow(() => parseProfiles(profile(ok)), ok);
    }
    for (const bad of ['http://localhost/cb', 'http://example.com:80/cb', 'https://u:p@me.example/cb', 'https://me.example/cb#x', 'ftp://me.example/cb']) {
      assert.throws(() => parseProfiles(profile(bad)), /must be http:\/\/127\.0\.0\.1\|localhost/, bad);
    }
  });

  it('checks state, issuer and errors in an authorization response', () => {
    const at = (q: string) => new URL(`https://me.example/cb?${q}`);
    assert.deepEqual(readAuthorizationResponse(at('state=s&code=c'), 's'), { code: 'c' });
    assert.equal(readAuthorizationResponse(at('state=x&code=c'), 's'), undefined);
    assert.deepEqual(readAuthorizationResponse(at('state=s&code=c&iss=https://evil.example'), 's', 'https://auth.example'), {
      error: 'issuer mismatch (https://evil.example)',
    });
    assert.deepEqual(readAuthorizationResponse(at('state=s&error=access_denied&error_description=no'), 's'), { error: 'access_denied no' });
  });

  it('serves a localhost callback on IPv4 and IPv6, on the configured path only', async () => {
    const cb = await startCallbackServer(0, 'st', 5_000, undefined, { host: 'localhost', path: '/oauth/cb' });
    const port = Number(new URL(cb.redirectUri).port);
    assert.match(cb.redirectUri, /^http:\/\/localhost:\d+\/oauth\/cb$/);
    assert.equal(await get('127.0.0.1', port, '/callback?state=st&code=c'), 404);
    let v6 = true;
    try {
      assert.equal(await get('::1', port, '/oauth/cb?state=wrong&code=c'), 404);
    } catch {
      v6 = false; // no IPv6 loopback on this machine
    }
    assert.equal(await get(v6 ? '::1' : '127.0.0.1', port, '/oauth/cb?state=st&code=the-code'), 200);
    assert.equal(await cb.code, 'the-code');
  });
});
