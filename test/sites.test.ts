import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it, mock } from 'node:test';
import { addSavedSites, connect, savedSites, signIns } from '../src/bridge.ts';
import { credentialsFile, loadConfig } from '../src/config.ts';
import { formatError } from '../src/format.ts';
import { parseProfiles } from '../src/profiles.ts';
import { siteMeta } from '../src/server.ts';
import {
  ATLASSIAN_SITES,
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
    // jira.acme.com is abc's custom domain: same cloud id.
    const cloudId = { 'abc.atlassian.net': ABC, 'xyz.atlassian.net': XYZ, 'jira.acme.com': ABC }[host];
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
    assert.equal(normaliseSite('abc', ATLASSIAN_SITES), 'abc.atlassian.net');
    // Without a site identity hook a bare name is not a site.
    assert.equal(normaliseSite('abc'), undefined);
    assert.equal(matchSite('abc', ['abc.atlassian.net']), undefined);
    assert.equal(matchSite('abc', ['abc.atlassian.net'], ATLASSIAN_SITES), 'abc.atlassian.net');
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

  it('keeps a site it cannot check as a label, says so once, and records nothing', async () => {
    const errors = mock.method(console, 'error', () => {});
    try {
      const { sign, store } = memoryStore('opaque-atlassian-token');
      const { fetchFn, lookups } = tenantFetch();
      assert.deepEqual(await identifySite(sign, { host: 'unread.atlassian.net', fetchFn }), { host: 'unread.atlassian.net' });
      assert.deepEqual(await identifySite(sign, { host: 'unread.atlassian.net', fetchFn }), { host: 'unread.atlassian.net' });
      assert.deepEqual(lookups, []);
      assert.equal(store.saved.length, 0, 'an unchecked site is never recorded as confirmed');
      const said = errors.mock.calls.map((c) => c.arguments.join(' ')).filter((l) => l.includes('unread.atlassian.net'));
      assert.equal(said.length, 1);
      assert.match(said[0]!, /is not checked; it is a label only/);
    } finally {
      errors.mock.restore();
    }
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
    assert.deepEqual(profiles.integrations.get('rovo')!.sites, ['abc.atlassian.net', 'xyz.atlassian.net']);
    assert.deepEqual(parseProfiles({ agents: { rovo: { preset: 'rovo' } } }).integrations.get('rovo')!.sites, []);
    assert.throws(() => parseProfiles({ agents: { rovo: { preset: 'rovo', sites: ['abc', 'abc.atlassian.net'] } } }), /listed twice/);
    assert.throws(() => parseProfiles({ agents: { rovo: { preset: 'rovo', sites: ['not a host'] } } }), /must be a hostname/);
    assert.throws(() => parseProfiles({ agents: { rovo: { preset: 'rovo', sites: [] } } }), /sites/);
  });

  it('keeps one credentials file per site', () => {
    const config = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: '/creds' });
    assert.equal(credentialsFile(config, 'rovo'), join('/creds', 'rovo.json'));
    assert.equal(credentialsFile(config, 'rovo', 'abc.atlassian.net'), join('/creds', 'rovo@abc.atlassian.net.json'));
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
          auth: { type: 'oauth', authorizationEndpoint: 'https://auth.atlassian.com/authorize', tokenEndpoint: 'https://auth.atlassian.com/oauth/token' },
          sites: ['abc.atlassian.net', 'xyz.atlassian.net'],
          siteIdentity: 'atlassian',
        },
      },
    }).integrations.get('rovo')!;
    const record = (token: string) => ({
      issuer: 'https://auth.atlassian.com',
      tokenEndpoint: 'https://auth.atlassian.com/oauth/token',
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
    assert.deepEqual(await savedSites(config, 'rovo', ATLASSIAN_SITES), ['xyz.atlassian.net'], 'the moved sign-in counts as its site');
    assert.deepEqual(await xyz.identify(), { host: 'xyz.atlassian.net', cloudId: XYZ, orgId: ORG });
    assert.equal(abc.site, 'abc.atlassian.net');
  });

  it('reuses a sign-in saved under a site name it was never confirmed for', async () => {
    const { dir, config, profile, record } = await setup();
    // A mistyped `login --site typo` that actually signed in to xyz, and a confirmed abc sign-in.
    await new AuthStore(credentialsFile(config, 'rovo', 'typo.atlassian.net')).save(record(atlassianToken(XYZ)));
    await new AuthStore(credentialsFile(config, 'rovo', 'abc.atlassian.net')).save({
      ...record(atlassianToken(ABC)),
      site: { host: 'abc.atlassian.net', cloudId: ABC },
    });
    await connect(profile, config, tenantFetch().fetchFn, {}, 'xyz.atlassian.net');
    assert.deepEqual((await readdir(dir)).sort(), ['rovo@abc.atlassian.net.json', 'rovo@xyz.atlassian.net.json']);
    assert.deepEqual(await savedSites(config, 'rovo', ATLASSIAN_SITES), ['abc.atlassian.net', 'xyz.atlassian.net']);
  });

  it('accepts a custom domain as a site, checked against its own tenant_info', async () => {
    const { config, profile, record } = await setup();
    profile.sites = ['jira.acme.com'];
    await new AuthStore(credentialsFile(config, 'rovo', 'jira.acme.com')).save(record(atlassianToken(ABC)));
    const bridge = await connect(profile, config, tenantFetch().fetchFn, {}, 'jira.acme.com');
    assert.deepEqual(await bridge.identify(), { host: 'jira.acme.com', cloudId: ABC, orgId: ORG });
    assert.equal(matchSite('https://JIRA.acme.com/browse/X-1', profile.sites), 'jira.acme.com');
  });

  it('moves a sign-in to a new name of the same site (rename or custom domain)', async () => {
    const { dir, config, profile, record } = await setup();
    await new AuthStore(credentialsFile(config, 'rovo', 'abc.atlassian.net')).save({
      ...record(atlassianToken(ABC)),
      site: { host: 'abc.atlassian.net', cloudId: ABC, orgId: ORG },
    });
    // A confirmed sign-in for another site (xyz) stays where it is.
    await new AuthStore(credentialsFile(config, 'rovo', 'xyz.atlassian.net')).save({
      ...record(atlassianToken(XYZ)),
      site: { host: 'xyz.atlassian.net', cloudId: XYZ },
    });
    profile.sites = ['jira.acme.com', 'xyz.atlassian.net'];
    const bridge = await connect(profile, config, tenantFetch().fetchFn, {}, 'jira.acme.com');
    assert.deepEqual((await readdir(dir)).sort(), ['rovo@jira.acme.com.json', 'rovo@xyz.atlassian.net.json']);
    assert.deepEqual(await bridge.identify(), { host: 'jira.acme.com', cloudId: ABC, orgId: ORG });
    assert.deepEqual(await savedSites(config, 'rovo', ATLASSIAN_SITES), ['jira.acme.com', 'xyz.atlassian.net']);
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
    assert.deepEqual(await savedSites(config, 'rovo', ATLASSIAN_SITES), ['new.atlassian.net', 'old.atlassian.net']);

    profile.sites = ['abc.atlassian.net'];
    await addSavedSites(config, [profile]);
    assert.deepEqual(profile.sites, ['abc.atlassian.net', 'new.atlassian.net', 'old.atlassian.net']);
    assert.deepEqual(await savedSites(loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: '/nonexistent/creds' }), 'rovo', ATLASSIAN_SITES), []);
  });

  it('without siteIdentity, treats an Atlassian sign-in\'s site as a label: no claims, lookups or moves', async () => {
    const { dir, config, profile, record } = await setup();
    delete profile.siteIdentity;
    await new AuthStore(credentialsFile(config, 'rovo')).save(record(atlassianToken(XYZ)));
    const { fetchFn, lookups } = tenantFetch();
    const abc = await connect(profile, config, fetchFn, {}, 'abc.atlassian.net');
    assert.deepEqual(await readdir(dir), ['rovo.json'], 'the single sign-in is not moved by its token claims');
    assert.deepEqual(await abc.identify(), { host: 'abc.atlassian.net' });
    assert.deepEqual(lookups, []);
    // A sign-in saved under a site name counts as that site; its token is not read.
    await new AuthStore(credentialsFile(config, 'rovo', 'new.atlassian.net')).save(record(atlassianToken(ABC)));
    assert.deepEqual(await savedSites(config, 'rovo'), ['new.atlassian.net']);
    assert.deepEqual(await savedSites(config, 'rovo', ATLASSIAN_SITES), [], 'with the hook it must be confirmed first');
  });

  it("reads token claims only from sign-ins issued by the hook's provider", async () => {
    const { dir, config, profile, record } = await setup();
    const foreign = (token: string) => ({ ...record(token), issuer: 'https://idp.example' });
    await new AuthStore(credentialsFile(config, 'rovo')).save(foreign(atlassianToken(ABC)));
    await new AuthStore(credentialsFile(config, 'rovo', 'xyz.atlassian.net')).save(foreign(atlassianToken(ABC)));
    await new AuthStore(credentialsFile(config, 'rovo', 'new.atlassian.net')).save(foreign(atlassianToken(XYZ)));
    const { fetchFn, lookups } = tenantFetch();
    await connect(profile, config, fetchFn, {}, 'abc.atlassian.net');
    assert.deepEqual(lookups, [], 'no site lookups for another provider\'s sign-in');
    assert.ok(!(await readdir(dir)).includes('rovo@abc.atlassian.net.json'), 'the single sign-in is not moved by its token claims');
    // Unread, the sign-in counts as the site it was saved under, as without the hook.
    assert.deepEqual(await savedSites(config, 'rovo', ATLASSIAN_SITES), ['new.atlassian.net', 'xyz.atlassian.net']);
    const xyz = (await signIns(config, profile)).find((s) => s.site === 'xyz.atlassian.net');
    assert.deepEqual(xyz, { site: 'xyz.atlassian.net', state: 'signed-in' }, 'no identity taken from the token');
  });

  it('refuses sites the profile does not list', async () => {
    const { config, profile } = await setup();
    await assert.rejects(connect(profile, config, tenantFetch().fetchFn, {}, 'other.atlassian.net'), /has no site other\.atlassian\.net/);
  });
});

describe('list_agents', () => {
  it('lists agents with their skills, sites, sign-ins and accounts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'a2a-list-'));
    try {
      const { describeSignIns } = await import('../src/server.ts');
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
      // A single sign-in confirmed for abc (from before sites), and a confirmed second site with its account.
      await new AuthStore(credentialsFile(config, 'rovo')).save(record(atlassianToken(ABC), { site: { host: 'abc.atlassian.net', cloudId: ABC, orgId: ORG } }));
      await new AuthStore(credentialsFile(config, 'rovo', 'new.atlassian.net')).save(
        record(atlassianToken(XYZ), { site: { host: 'new.atlassian.net', cloudId: XYZ, orgId: ORG, accountId: 'acc-1', accountName: 'Ada Lovelace' } }),
      );
      const cards = async (p: { name: string }) => {
        if (p.name === 'rovo') return { skills: [{ id: 'work-in-jira' }, { id: 'work-in-confluence' }] };
        if (p.name === 'solo') throw new Error('HTTP 503');
        return undefined;
      };

      assert.equal(
        await describeSignIns(config, profiles, cards),
        [
          '- rovo (default): Atlassian Rovo: searches, summarises, creates and edits Jira work items and Confluence pages.',
          '  skills: work-in-jira, work-in-confluence',
          '  site https://xyz.atlassian.net: not signed in (signs in on the next call)',
          `  site https://abc.atlassian.net: signed in (cloud id ${ABC}, organization ${ORG})`,
          `  site https://new.atlassian.net: signed in (cloud id ${XYZ}, organization ${ORG}, account Ada Lovelace (acc-1))`,
          '- solo: A2A agent',
          '  skills: unavailable (HTTP 503)',
          '  sign-in: not signed in (signs in on the next call)',
          '- keyed: A2A agent',
          '  skills: (no agent card)',
          '  auth: API key; no sign-in needed',
        ].join('\n'),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('account', () => {
  const ME = 'https://api.atlassian.com/me';
  function meFetch(body: object, status = 200) {
    const calls: Array<{ url: string; auth: string | null; redirect: RequestInit['redirect'] }> = [];
    const tenants = tenantFetch().fetchFn;
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) !== ME) return tenants(url, init);
      calls.push({ url: String(url), auth: new Headers(init?.headers).get('authorization'), redirect: init?.redirect });
      return Response.json(body, { status });
    }) as typeof fetch;
    return { fetchFn, calls };
  }

  it('records the account id from the token and its name from /me, once', async () => {
    const token = atlassianToken(ABC, { sub: 'acc-1' });
    const { fetchFn, calls } = meFetch({ account_id: 'acc-1', name: 'Ada Lovelace', email: 'not-kept@example.com' });
    const { sign, store } = memoryStore(token);
    const site = await identifySite(sign, { host: 'abc.atlassian.net', fetchFn });
    assert.deepEqual(site, { host: 'abc.atlassian.net', cloudId: ABC, orgId: ORG, accountId: 'acc-1', accountName: 'Ada Lovelace' });
    await identifySite(sign, { host: 'abc.atlassian.net', fetchFn });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { url: ME, auth: `Bearer ${token}`, redirect: 'error' });
    assert.equal(store.saved.length, 1);
    assert.deepEqual(siteMeta(site), { site: 'https://abc.atlassian.net', organization: ORG, account: 'Ada Lovelace (acc-1)' });
  });

  it('keeps just the id when /me fails or describes another account', async () => {
    for (const fetchFn of [meFetch({}, 403).fetchFn, meFetch({ account_id: 'someone-else', name: 'Eve' }).fetchFn]) {
      const { sign } = memoryStore(atlassianToken(ABC, { sub: 'acc-1' }));
      const site = await identifySite(sign, { fetchFn });
      assert.equal(site?.accountId, 'acc-1');
      assert.equal(site?.accountName, undefined);
      assert.deepEqual(siteMeta(site).account, 'acc-1');
    }
  });

  it('asks again after the sign-in switches to another account', async () => {
    const { fetchFn, calls } = meFetch({ account_id: 'acc-2', name: 'Grace Hopper' });
    const { sign } = memoryStore(atlassianToken(ABC, { sub: 'acc-2' }), { cloudId: ABC, accountId: 'acc-1', accountName: 'Ada Lovelace' });
    assert.equal((await identifySite(sign, { fetchFn }))?.accountName, 'Grace Hopper');
    assert.equal(calls.length, 1);
  });
});

describe('per-site endpoint templates ({site}, {cloudId})', () => {
  it('fills {cloudId} from tenant_info and {site} from the hostname', async () => {
    const { fillEndpoint } = await import('../src/sites.ts');
    const { fetchFn } = tenantFetch();
    assert.equal(
      await fillEndpoint('https://api.atlassian.com/svc/jira/{cloudId}/apps/app_env/a2a', 'abc.atlassian.net', fetchFn, ATLASSIAN_SITES),
      `https://api.atlassian.com/svc/jira/${ABC}/apps/app_env/a2a`,
    );
    assert.equal(await fillEndpoint('https://{site}/gateway/api/svc/jira/apps/app_env/a2a', 'xyz.atlassian.net', fetchFn), 'https://xyz.atlassian.net/gateway/api/svc/jira/apps/app_env/a2a');
    assert.equal(await fillEndpoint('https://agent.example/a2a', undefined, fetchFn), 'https://agent.example/a2a');
    await assert.rejects(fillEndpoint('https://{site}/a2a', undefined, fetchFn), /per site .*choose a site/);
    await assert.rejects(fillEndpoint('https://{site}/a2a', '127.0.0.1', fetchFn), /not a site hostname/);
    await assert.rejects(fillEndpoint('https://api.example.com/{cloudId}/a2a', 'abc.atlassian.net', fetchFn), /\{cloudId\} needs "siteIdentity"/);
  });

  it('accepts templates in profiles and needs a site to connect', async () => {
    const profiles = parseProfiles({
      agents: {
        app: { endpoint: { url: 'https://api.atlassian.com/svc/jira/{cloudId}/apps/a_e/a2a', version: '1.0' }, auth: { type: 'none' }, siteIdentity: 'atlassian' },
      },
    });
    assert.throws(() => parseProfiles({ agents: { app: { endpoint: { url: 'http://{site}/a2a', version: '1.0' }, auth: { type: 'none' } } } }), /https/);
    const config = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: '/nonexistent' });
    const app = profiles.integrations.get('app')!;
    await assert.rejects(connect(app, config, tenantFetch().fetchFn, {}), /choose a site/);
    app.sites.push('abc.atlassian.net');
    const bridge = await connect(app, config, tenantFetch().fetchFn, {}, 'abc.atlassian.net');
    assert.equal(bridge.endpoint.url, `https://api.atlassian.com/svc/jira/${ABC}/apps/a_e/a2a`);
  });
});
