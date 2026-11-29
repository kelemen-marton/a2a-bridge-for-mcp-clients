import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { addSavedSites, connect, savedSites } from '../src/bridge.ts';
import { credentialsFile, loadConfig } from '../src/config.ts';
import { formatError } from '../src/format.ts';
import { parseProfiles } from '../src/profiles.ts';
import { siteMeta } from '../src/server.ts';
import {
  atlassianTokenSites,
  confirmSite,
  identifySite,
  lookupCloudId,
  matchSite,
  normaliseSite,
  SiteMismatchError,
  sitesMentioned,
  type SiteIdentity,
} from '../src/sites.ts';
import { AuthStore } from '../src/store.ts';

const ABC = '11111111-1111-4111-8111-111111111111';
const XYZ = '22222222-2222-4222-8222-222222222222';
const ORG = '065fd618-b61f-4027-952c-37f75b2f09da';

/** An unsigned JWT shaped like Atlassian's Rovo access tokens. */
function atlassianToken(cloudId: string, extra: Record<string, unknown> = {}): string {
  const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
  const claims = {
    iss: 'https://auth.atlassian.com',
    aud: ['client-id', `ari:cloud:rovo::site/${cloudId}`, `ari:cloud:jira::site/${cloudId}`, `ari:cloud:jira:${cloudId}:workspace/abc`],
    'https://atlassian.com/orgId': ORG,
    ...extra,
  };
  return `${b64({ alg: 'none' })}.${b64(claims)}.sig`;
}

/** tenant_info for two sites; counts lookups. */
function tenantFetch(): { fetchFn: typeof fetch; lookups: string[] } {
  const lookups: string[] = [];
  const fetchFn = (async (url: string | URL | Request) => {
    const host = new URL(String(url)).hostname;
    lookups.push(host);
    const cloudId = { 'abc.atlassian.net': ABC, 'xyz.atlassian.net': XYZ }[host];
    return cloudId ? Response.json({ cloudId }) : new Response('not found', { status: 404 });
  }) as typeof fetch;
  return { fetchFn, lookups };
}

function memoryStore(token: string, stored?: SiteIdentity) {
  const store = { token, stored, saved: [] as SiteIdentity[] };
  return {
    store,
    sign: {
      accessToken: async () => store.token,
      storedSite: async () => store.stored,
      saveSite: async (site: SiteIdentity) => {
        store.saved.push(site);
        store.stored = site;
      },
    },
  };
}

describe('site names', () => {
  it('normalises URLs, hostnames and bare Atlassian site names', () => {
    assert.equal(normaliseSite('https://ABC.atlassian.net/wiki/home'), 'abc.atlassian.net');
    assert.equal(normaliseSite('abc.atlassian.net.'), 'abc.atlassian.net');
    assert.equal(normaliseSite('abc'), 'abc.atlassian.net');
    assert.equal(normaliseSite('jira.example.com:443/x'), 'jira.example.com');
    assert.equal(normaliseSite('not a site'), undefined);
    assert.equal(normaliseSite(''), undefined);
    assert.equal(matchSite('https://xyz.atlassian.net', ['abc.atlassian.net', 'xyz.atlassian.net']), 'xyz.atlassian.net');
    assert.equal(matchSite('other', ['abc.atlassian.net']), undefined);
  });

  it('finds configured sites named in free text', () => {
    const sites = ['abc.atlassian.net', 'xyz.atlassian.net'];
    assert.deepEqual(sitesMentioned('Ask Rovo on abc.atlassian.net, what did I edit last?', sites), ['abc.atlassian.net']);
    assert.deepEqual(sitesMentioned('Compare https://ABC.atlassian.net/browse/X-1 with xyz.atlassian.net', sites), sites);
    assert.deepEqual(sitesMentioned('see notabc.atlassian.net or abc.atlassian.network', sites), []);
  });
});

describe('Atlassian token sites', () => {
  it('reads site cloud ids and the organization from the token', () => {
    assert.deepEqual(atlassianTokenSites(atlassianToken(ABC)), { cloudIds: [ABC], orgId: ORG });
  });

  it('ignores tokens from other issuers and opaque tokens', () => {
    assert.equal(atlassianTokenSites(atlassianToken(ABC, { iss: 'https://login.example.com' })), undefined);
    assert.equal(atlassianTokenSites('opaque-token'), undefined);
    assert.equal(atlassianTokenSites('a.b.c'), undefined);
  });

  it("looks up a site's cloud id from its public tenant_info", async () => {
    const { fetchFn } = tenantFetch();
    assert.equal(await lookupCloudId('abc.atlassian.net', fetchFn), ABC);
    await assert.rejects(lookupCloudId('nope.atlassian.net', fetchFn), /not an Atlassian Cloud site/);
  });
});

describe('identifySite', () => {
  it('checks a configured site against the token once, then reuses the stored identity', async () => {
    const { fetchFn, lookups } = tenantFetch();
    const { sign, store } = memoryStore(atlassianToken(ABC));
    const expected = { host: 'abc.atlassian.net', cloudId: ABC, orgId: ORG };
    assert.deepEqual(await identifySite(sign, { host: 'abc.atlassian.net', fetchFn }), expected);
    assert.deepEqual(await identifySite(sign, { host: 'abc.atlassian.net', fetchFn }), expected);
    assert.deepEqual(lookups, ['abc.atlassian.net']);
    assert.equal(store.saved.length, 1);
  });

  it('refuses a sign-in for another site, without recording it', async () => {
    const { fetchFn } = tenantFetch();
    const { sign, store } = memoryStore(atlassianToken(XYZ));
    await assert.rejects(identifySite(sign, { host: 'abc.atlassian.net', fetchFn }), (err: unknown) => {
      assert.ok(err instanceof SiteMismatchError);
      assert.match(err.message, new RegExp(`another Atlassian site \\(cloud id ${XYZ}\\), not abc\\.atlassian\\.net`));
      return true;
    });
    assert.equal(store.saved.length, 0);
  });

  it('re-checks when the token now belongs to another site', async () => {
    const { fetchFn } = tenantFetch();
    const { sign } = memoryStore(atlassianToken(XYZ), { host: 'abc.atlassian.net', cloudId: ABC });
    assert.deepEqual(await identifySite(sign, { fetchFn }), { cloudId: XYZ, orgId: ORG });
  });

  it('without a configured site, keeps a host confirmed at login', async () => {
    const { fetchFn, lookups } = tenantFetch();
    const { sign } = memoryStore(atlassianToken(ABC));
    assert.deepEqual(await identifySite(sign, { fetchFn }), { cloudId: ABC, orgId: ORG });
    assert.deepEqual(await confirmSite(sign, 'abc.atlassian.net', fetchFn), { host: 'abc.atlassian.net', cloudId: ABC, orgId: ORG });
    assert.deepEqual(await identifySite(sign, { fetchFn }), { host: 'abc.atlassian.net', cloudId: ABC, orgId: ORG });
    await assert.rejects(confirmSite(sign, 'xyz.atlassian.net', fetchFn), SiteMismatchError);
    assert.deepEqual(lookups, ['abc.atlassian.net', 'xyz.atlassian.net']);
  });

  it('labels non-Atlassian sign-ins with the configured site only', async () => {
    const { sign } = memoryStore('opaque');
    assert.deepEqual(await identifySite(sign, { host: 'tenant.example.com' }), { host: 'tenant.example.com' });
    assert.equal(await identifySite(sign), undefined);
  });
});

describe('site metadata and advice', () => {
  it('shows the site URL, or the cloud id, and the organization', () => {
    assert.deepEqual(siteMeta({ host: 'abc.atlassian.net', cloudId: ABC, orgId: ORG }), { site: 'https://abc.atlassian.net', organization: ORG });
    assert.deepEqual(siteMeta({ cloudId: ABC }), { site: `cloud id ${ABC}` });
    assert.deepEqual(siteMeta(undefined), {});
  });

  it('tells how to sign in to the right site', () => {
    const text = formatError(new SiteMismatchError('abc.atlassian.net', { cloudId: XYZ }), { agent: 'rovo', site: 'abc.atlassian.net', command: 'a2a-bridge' });
    assert.match(text, /The wrong sign-in was removed\..*`a2a-bridge login rovo --site abc\.atlassian\.net`/s);
  });
});

describe('profile sites', () => {
  it('normalises sites and rejects duplicates and non-hostnames', () => {
    const profiles = parseProfiles({ agents: { rovo: { preset: 'rovo', sites: ['https://ABC.atlassian.net', 'xyz'] } } });
    assert.deepEqual(profiles.agents.get('rovo')!.sites, ['abc.atlassian.net', 'xyz.atlassian.net']);
    assert.deepEqual(parseProfiles({ agents: { rovo: { preset: 'rovo' } } }).agents.get('rovo')!.sites, []);
    assert.throws(() => parseProfiles({ agents: { rovo: { preset: 'rovo', sites: ['abc', 'abc.atlassian.net'] } } }), /listed twice/);
    assert.throws(() => parseProfiles({ agents: { rovo: { preset: 'rovo', sites: ['not a host'] } } }), /must be a hostname/);
    assert.throws(() => parseProfiles({ agents: { rovo: { preset: 'rovo', sites: [] } } }), /sites/);
  });

  it('keeps one credentials file per site', () => {
    const config = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: '/creds' });
    assert.equal(credentialsFile(config, 'rovo'), '/creds/rovo.json');
    assert.equal(credentialsFile(config, 'rovo', 'abc.atlassian.net'), '/creds/rovo@abc.atlassian.net.json');
  });
});

describe('per-site sign-ins', () => {
  const dirs: string[] = [];
  after(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });

  async function setup() {
    const dir = await mkdtemp(join(tmpdir(), 'a2a-sites-'));
    dirs.push(dir);
    const config = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: dir });
    const profile = parseProfiles({
      agents: {
        rovo: {
          endpoint: { url: 'https://a2a.example/v1/rovo', version: '0.3' },
          auth: { type: 'oauth', authorizationEndpoint: 'https://auth.example/authorize', tokenEndpoint: 'https://auth.example/oauth/token' },
          sites: ['abc.atlassian.net', 'xyz.atlassian.net'],
        },
      },
    }).agents.get('rovo')!;
    const record = (token: string) => ({
      issuer: 'https://auth.example',
      tokenEndpoint: 'https://auth.example/oauth/token',
      endpoint: 'https://a2a.example/v1/rovo',
      client: { clientId: 'c', redirectUri: 'http://127.0.0.1:33418/callback' },
      tokens: { accessToken: token, expiresAt: Date.now() + 3_600_000 },
    });
    return { dir, config, profile, record };
  }

  it('moves an existing single-site sign-in to the site it belongs to', async () => {
    const { dir, config, profile, record } = await setup();
    await new AuthStore(credentialsFile(config, 'rovo')).save(record(atlassianToken(XYZ)));
    const { fetchFn } = tenantFetch();

    const abc = await connect(profile, config, fetchFn, {}, 'abc.atlassian.net');
    assert.deepEqual(await readdir(dir), ['rovo.json'], 'not the sign-in for abc');
    const xyz = await connect(profile, config, fetchFn, {}, 'xyz.atlassian.net');
    assert.deepEqual(await readdir(dir), ['rovo@xyz.atlassian.net.json']);
    assert.deepEqual(await xyz.identify(), { host: 'xyz.atlassian.net', cloudId: XYZ, orgId: ORG });
    assert.equal(abc.site, 'abc.atlassian.net');
  });

  it('reuses a sign-in saved under a site name it was never confirmed for', async () => {
    const { dir, config, profile, record } = await setup();
    // A mistyped `login --site typo` that actually signed in to xyz, and a confirmed abc sign-in.
    await new AuthStore(credentialsFile(config, 'rovo', 'typo.atlassian.net')).save(record(atlassianToken(XYZ)));
    await new AuthStore(credentialsFile(config, 'rovo', 'abc.atlassian.net')).save({
      ...record(atlassianToken(XYZ)),
      site: { host: 'abc.atlassian.net', cloudId: XYZ },
    });
    await connect(profile, config, tenantFetch().fetchFn, {}, 'xyz.atlassian.net');
    assert.deepEqual((await readdir(dir)).sort(), ['rovo@abc.atlassian.net.json', 'rovo@xyz.atlassian.net.json']);
  });

  it('drops the tokens of a sign-in for the wrong site', async () => {
    const { config, profile, record } = await setup();
    const file = credentialsFile(config, 'rovo', 'abc.atlassian.net');
    await new AuthStore(file).save(record(atlassianToken(XYZ)));
    const bridge = await connect(profile, config, tenantFetch().fetchFn, {}, 'abc.atlassian.net');
    await assert.rejects(bridge.identify(), SiteMismatchError);
    const saved = await new AuthStore(file).load();
    assert.equal(saved?.tokens, undefined);
    assert.equal(saved?.client.clientId, 'c', 'the client registration is kept');
  });

  it('counts saved sign-ins as sites, so login --site is all it takes to add one', async () => {
    const { config, profile, record } = await setup();
    const save = (file: string, auth: object) => new AuthStore(file).save(auth as Parameters<AuthStore['save']>[0]);
    await save(credentialsFile(config, 'rovo', 'new.atlassian.net'), { ...record(atlassianToken(ABC)), site: { host: 'new.atlassian.net', cloudId: ABC } });
    // An Atlassian sign-in never confirmed for its name (a mistyped site) is not a site.
    await save(credentialsFile(config, 'rovo', 'typo.atlassian.net'), record(atlassianToken(ABC)));
    // A sign-in that was dropped (wrong site) keeps only its client: not a site.
    const { tokens: _, ...noTokens } = record(atlassianToken(ABC));
    await save(credentialsFile(config, 'rovo', 'dropped.atlassian.net'), noTokens);
    // The single sign-in counts once its host is known.
    await save(credentialsFile(config, 'rovo'), { ...record(atlassianToken(XYZ)), site: { host: 'old.atlassian.net', cloudId: XYZ } });
    // Other agents' files and lock files are ignored.
    await save(credentialsFile(config, 'other', 'x.atlassian.net'), record('t'));
    assert.deepEqual(await savedSites(config, 'rovo'), ['new.atlassian.net', 'old.atlassian.net']);

    profile.sites = ['abc.atlassian.net'];
    await addSavedSites(config, [profile]);
    assert.deepEqual(profile.sites, ['abc.atlassian.net', 'new.atlassian.net', 'old.atlassian.net']);
    assert.deepEqual(await savedSites(loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: '/nonexistent/creds' }), 'rovo'), []);
  });

  it('refuses sites the profile does not list', async () => {
    const { config, profile } = await setup();
    await assert.rejects(connect(profile, config, tenantFetch().fetchFn, {}, 'other.atlassian.net'), /has no site other\.atlassian\.net/);
  });
});

describe('list_agents', () => {
  it('lists agents with their sites and sign-ins, from disk only', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'a2a-list-'));
    try {
      const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
      const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
      const { createServer } = await import('../src/server.ts');
      const config = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: dir });
      const profiles = parseProfiles({
        default: 'rovo',
        agents: {
          rovo: { preset: 'rovo', sites: ['xyz.atlassian.net'] },
          solo: { cardUrl: 'https://solo.example/card' },
          keyed: { endpoint: { url: 'https://k.example/a2a', version: '1.0' }, auth: { type: 'header', name: 'X-Key', valueEnv: 'A2A_BRIDGE_SECRET_K' } },
        },
      });
      const record = (token: string, extra: object = {}) => ({
        issuer: 'https://auth.atlassian.com',
        client: { clientId: 'c', redirectUri: 'http://127.0.0.1:33418/callback' },
        tokens: { accessToken: token, refreshToken: 'r', expiresAt: 1 },
        ...extra,
      });
      // A single sign-in confirmed for abc (from before sites), and a confirmed second site.
      await new AuthStore(credentialsFile(config, 'rovo')).save(record(atlassianToken(ABC), { site: { host: 'abc.atlassian.net', cloudId: ABC, orgId: ORG } }));
      await new AuthStore(credentialsFile(config, 'rovo', 'new.atlassian.net')).save(record(atlassianToken(XYZ), { site: { host: 'new.atlassian.net', cloudId: XYZ, orgId: ORG } }));

      const server = createServer(config, profiles);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'test', version: '0' });
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const result = await client.callTool({ name: 'list_agents', arguments: {} });
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      await client.close();

      assert.equal(
        text,
        [
          '- rovo (default): Atlassian Rovo: searches, summarises, creates and edits Jira work items and Confluence pages.',
          '  site https://xyz.atlassian.net: not signed in (signs in on the next call)',
          `  site https://abc.atlassian.net: signed in (cloud id ${ABC}, organization ${ORG})`,
          `  site https://new.atlassian.net: signed in (cloud id ${XYZ}, organization ${ORG})`,
          '- solo: A2A agent',
          '  sign-in: not signed in (signs in on the next call)',
          '- keyed: A2A agent',
          '  auth: API key; no sign-in needed',
        ].join('\n'),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
