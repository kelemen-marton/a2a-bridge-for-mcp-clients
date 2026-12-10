import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it, mock } from 'node:test';
import { connect } from '../src/bridge.ts';
import { credentialsFile, loadConfig } from '../src/config.ts';
import { parseProfiles } from '../src/profiles.ts';
import { missingSiteIdentity, normaliseSite } from '../src/sites.ts';
import { AuthStore, withLocks } from '../src/store.ts';

const ABC = '11111111-1111-4111-8111-111111111111';
const XYZ = '22222222-2222-4222-8222-222222222222';
const ORG = '065fd618-b61f-4027-952c-37f75b2f09da';

/** An unsigned JWT shaped like Atlassian's Rovo access tokens. */
function atlassianToken(cloudId: string): string {
  const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
  const claims = { iss: 'https://auth.atlassian.com', aud: [`ari:cloud:rovo::site/${cloudId}`], 'https://atlassian.com/orgId': ORG };
  return `${b64({ alg: 'none' })}.${b64(claims)}.sig`;
}

const dirs: string[] = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'a2a-deferred-'));
  dirs.push(dir);
  const config = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: dir });
  const profile = parseProfiles({
    agents: {
      rovo: {
        endpoint: { url: 'https://a2a.example/v1/rovo', version: '0.3' },
        auth: { type: 'oauth', authorizationEndpoint: 'https://auth.atlassian.com/authorize', tokenEndpoint: 'https://auth.atlassian.com/oauth/token' },
        sites: ['abc.atlassian.net', 'xyz.atlassian.net'],
        siteIdentity: 'atlassian',
      },
    },
  }).integrations.get('rovo')!;
  const record = (token: string, site?: { host: string; cloudId: string }) => ({
    issuer: 'https://auth.atlassian.com',
    tokenEndpoint: 'https://auth.atlassian.com/oauth/token',
    endpoint: 'https://a2a.example/v1/rovo',
    client: { clientId: 'c', redirectUri: 'http://127.0.0.1:33418/callback' },
    tokens: { accessToken: token, expiresAt: Date.now() + 3_600_000 },
    ...(site ? { site } : {}),
  });
  return { dir, config, profile, record };
}

const tenantFetch = (async (url: string | URL | Request) => {
  const host = new URL(String(url)).hostname;
  const cloudId = { 'abc.atlassian.net': ABC, 'xyz.atlassian.net': XYZ }[host];
  return cloudId ? Response.json({ cloudId }) : new Response('not found', { status: 404 });
}) as typeof fetch;

describe('#25: saved sign-in changes are serialised', () => {
  it('runs jobs that lock the same pair of files one at a time, in either order, without deadlock', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'a2a-locks-'));
    dirs.push(dir);
    const a = new AuthStore(join(dir, 'a.json'));
    const b = new AuthStore(join(dir, 'b.json'));
    let active = 0;
    let max = 0;
    const pair = (stores: AuthStore[]) =>
      withLocks(stores, async () => {
        active++;
        max = Math.max(max, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
      });
    await Promise.all([pair([a, b]), pair([b, a]), pair([a, b]), pair([b, a])]);
    assert.equal(max, 1);
  });

  it('does not overwrite a sign-in that appeared for the target while the adoption was pending', async () => {
    const { dir, config, profile, record } = await setup();
    // The target gets a sign-in after the single legacy sign-in was read, but before the move takes its lock.
    await new AuthStore(credentialsFile(config, 'rovo')).save(record(atlassianToken(ABC)));
    const target = new AuthStore(credentialsFile(config, 'rovo', 'abc.atlassian.net'));
    await target.save(record('target-token', { host: 'abc.atlassian.net', cloudId: ABC }));
    await connect(profile, config, tenantFetch, {}, 'abc.atlassian.net');
    assert.equal((await target.load())?.tokens?.accessToken, 'target-token', 'the existing sign-in is kept');
    assert.ok((await readdir(dir)).includes('rovo.json'), 'the legacy sign-in is not cleared');
  });
});

describe('#26: a sign-in confirmed for a configured name stays with that name', () => {
  it('does not move it to another configured name of the same site', async () => {
    const { dir, config, profile, record } = await setup();
    // Confirmed for abc, with a token whose claims name xyz's cloud id: the old code moved it to xyz.
    await new AuthStore(credentialsFile(config, 'rovo', 'abc.atlassian.net')).save(record(atlassianToken(XYZ), { host: 'abc.atlassian.net', cloudId: XYZ }));
    await connect(profile, config, tenantFetch, {}, 'xyz.atlassian.net');
    const files = (await readdir(dir)).sort();
    assert.deepEqual(files, ['rovo@abc.atlassian.net.json'], 'nothing moved to xyz');
  });
});

describe('#27: site names that resolve to an IP address are refused', () => {
  it('refuses IPv4 written with dots or dashes inside a name', () => {
    for (const name of ['10.0.0.1.nip.io', 'x.10.0.0.1.nip.io', '10-0-0-1.sslip.io', 'app-10-0-0-1.sslip.io', '127.0.0.1.nip.io']) {
      assert.equal(normaliseSite(name), undefined, name);
    }
  });

  it('refuses wildcard DNS services in every form they take', () => {
    for (const name of ['0a000001.nip.io', 'app-0a000001.nip.io', '--1.sslip.io', 'jira.lvh.me', 'x.localtest.me', 'a.traefik.me', 'nip.io']) {
      assert.equal(normaliseSite(name), undefined, name);
    }
  });

  it('keeps ordinary names, including ones with numbers in them', () => {
    for (const name of ['abc.atlassian.net', 'v1-2-3-4.example.com', 'jira2.example.com', 'a1.b22.example.com', 'snip.io.example.com', 'mylvh.me.example.com']) {
      assert.equal(normaliseSite(name), name, name);
    }
  });
});

describe('#28: a url card naming another origin is refused unless the profile allows it', () => {
  const card = { name: 'Agent', supportedInterfaces: [{ url: 'https://rpc.example.org/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }] };

  async function connectWith(extra: Record<string, unknown>) {
    const dir = await mkdtemp(join(tmpdir(), 'a2a-origin-'));
    dirs.push(dir);
    const config = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: dir });
    const profile = parseProfiles({ agents: { other: { url: 'https://agent.example.com/a', auth: { type: 'none' }, ...extra } } }).integrations.get('other')!;
    const requested: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      requested.push(String(input));
      return Response.json(card);
    }) as typeof fetch;
    return { connected: () => connect(profile, config, fetchFn), requested };
  }

  it('refuses the card endpoint, naming both origins and the setting', async () => {
    const { connected, requested } = await connectWith({});
    await assert.rejects(connected, (err: Error) => {
      assert.match(err.message, /https:\/\/rpc\.example\.org.*https:\/\/agent\.example\.com/);
      assert.match(err.message, /"allowedOrigins": \["https:\/\/rpc\.example\.org"\]/);
      return true;
    });
    assert.ok(requested.every((url) => !url.startsWith('https://rpc.example.org')), requested.join(', '));
  });

  it('connects when the profile lists the endpoint origin', async () => {
    const { connected } = await connectWith({ allowedOrigins: ['https://rpc.example.org'] });
    const bridge = await connected();
    assert.ok(bridge);
  });

  it('accepts only bare origins in allowedOrigins', () => {
    for (const bad of ['https://rpc.example.org/', 'https://rpc.example.org/a2a', 'http://rpc.example.org', 'https://rpc.example.org:443', 'https://u@rpc.example.org']) {
      assert.throws(() => parseProfiles({ agents: { other: { url: 'https://agent.example.com/a', allowedOrigins: [bad] } } }), Error, bad);
    }
    const ok = parseProfiles({ agents: { other: { url: 'https://agent.example.com/a', allowedOrigins: ['https://rpc.example.org:8443', 'http://localhost:9000'] } } });
    assert.deepEqual(ok.integrations.get('other')!.allowedOrigins, ['https://rpc.example.org:8443', 'http://localhost:9000']);
  });
});

describe('#29: the siteIdentity warning is given for Atlassian profiles without it', () => {
  it('names the profile and the fix, and only for Atlassian sign-ins without siteIdentity', () => {
    const atlassian = { type: 'oauth', authorizationEndpoint: 'https://auth.atlassian.com/authorize' };
    const warnings = missingSiteIdentity([
      { name: 'forge', auth: atlassian },
      { name: 'rovo', auth: atlassian, siteIdentity: 'atlassian' },
      { name: 'other', auth: { type: 'oauth', authorizationEndpoint: 'https://idp.example/authorize' } },
      { name: 'none', auth: { type: 'none' } },
    ]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /^WARNING: forge signs in with Atlassian/);
    assert.match(warnings[0]!, /"siteIdentity": "atlassian"/);
  });

  it('is not produced for the built-in profile', () => {
    assert.deepEqual(missingSiteIdentity([{ name: 'rovo', siteIdentity: 'atlassian', auth: { type: 'oauth', authorizationEndpoint: 'https://auth.atlassian.com/authorize' } }]), []);
  });
});

describe('#29: list_agents repeats the siteIdentity warning under the agent', () => {
  it('shows it for an Atlassian sign-in without siteIdentity, and not with it', async () => {
    const { describeSignIns } = await import('../src/server.ts');
    const { config } = await setup();
    const auth = { type: 'oauth', authorizationEndpoint: 'https://auth.atlassian.com/authorize', tokenEndpoint: 'https://auth.atlassian.com/oauth/token' };
    const profiles = parseProfiles({
      default: 'checked',
      agents: {
        checked: { endpoint: { url: 'https://a2a.example/v1/rovo', version: '0.3' }, auth, siteIdentity: 'atlassian' },
        unchecked: { endpoint: { url: 'https://a2a.example/v1/other', version: '0.3' }, auth },
      },
    });
    const lines = (await describeSignIns(config, profiles)).split('\n');
    const warning = lines.findIndex((l) => l.startsWith('  WARNING: unchecked signs in with Atlassian'));
    assert.ok(warning > lines.indexOf('- unchecked: A2A agent'));
    assert.equal(lines.filter((l) => l.includes('WARNING')).length, 1);
  });
});
