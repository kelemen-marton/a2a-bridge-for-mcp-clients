import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { connect, resolveQuirks } from '../src/bridge.ts';
import { loadConfig } from '../src/config.ts';
import {
  defaultProfiles,
  loadProfiles,
  parseProfiles,
  readSecret,
  resolveProfile,
  ROVO_CARD_URL,
} from '../src/profiles.ts';

describe('profiles', () => {
  it('defaults to the Rovo preset alone', () => {
    const { defaultAgent, integrations } = defaultProfiles();
    assert.equal(defaultAgent, 'rovo');
    assert.deepEqual([...integrations.keys()], ['rovo']);
    const rovo = integrations.get('rovo')!;
    assert.equal(rovo.cardUrl, ROVO_CARD_URL);
    assert.deepEqual(rovo.auth, { type: 'oauth', authorizeParams: { prompt: 'consent' } });
    assert.equal(rovo.quirks.streamDeltasWithoutAppend, true);
    assert.match(rovo.forbiddenHint ?? '', /Agent2Agent/);
  });

  it('lets a profile override preset values while keeping the rest', () => {
    const p = resolveProfile('rovo-eu', { preset: 'rovo', description: 'Mine', quirks: { streamDeltasWithoutAppend: false } });
    assert.equal(p.description, 'Mine');
    assert.equal(p.cardUrl, ROVO_CARD_URL);
    assert.equal(p.quirks.streamDeltasWithoutAppend, false);
  });

  it('parses a multi-agent file and picks the default', () => {
    const profiles = parseProfiles({
      default: 'helper',
      agents: {
        rovo: { preset: 'rovo' },
        helper: { cardUrl: 'https://helper.example/.well-known/agent-card.json', auth: { type: 'none' } },
        forge: {
          endpoint: { url: 'https://api.atlassian.com/svc/jira/c/apps/a_e/a2a', version: '0.3' },
          streaming: false,
          auth: {
            type: 'oauth',
            clientId: 'abc',
            clientSecretEnv: 'A2A_BRIDGE_SECRET_FORGE',
            authorizationEndpoint: 'https://auth.atlassian.com/authorize',
            tokenEndpoint: 'https://auth.atlassian.com/oauth/token',
            scopes: ['read:agent:custom', 'offline_access'],
            authorizeParams: { audience: 'api.atlassian.com' },
          },
        },
      },
    });
    assert.equal(profiles.defaultAgent, 'helper');
    assert.deepEqual([...profiles.integrations.keys()], ['rovo', 'helper', 'forge']);
    assert.equal(profiles.integrations.get('helper')!.quirks.streamDeltasWithoutAppend, undefined);
    assert.equal(profiles.integrations.get('forge')!.auth.type, 'oauth');
  });

  const invalid: Array<[string, unknown, RegExp]> = [
    ['plain http card', { agents: { a: { cardUrl: 'http://evil.example/card' } } }, /cardUrl: must be an https URL/],
    ['secret from an arbitrary variable', { agents: { a: { cardUrl: 'https://x', auth: { type: 'header', name: 'X-Key', valueEnv: 'AWS_SECRET_ACCESS_KEY' } } } }, /A2A_BRIDGE_SECRET_/],
    ['overriding protocol parameters', { agents: { a: { cardUrl: 'https://x', auth: { type: 'oauth', authorizeParams: { redirect_uri: 'https://evil' } } } } }, /cannot override/],
    ['replacing a protocol header', { agents: { a: { cardUrl: 'https://x', auth: { type: 'header', name: 'Content-Type', valueEnv: 'A2A_BRIDGE_SECRET_X' } } } }, /protocol header/],
    ['replacing the MCP session header', { agents: { a: { cardUrl: 'https://x', auth: { type: 'header', name: 'Mcp-Session-Id', valueEnv: 'A2A_BRIDGE_SECRET_X' } } } }, /protocol header/],
    ['replacing the trace header', { agents: { a: { cardUrl: 'https://x', auth: { type: 'header', name: 'traceparent', valueEnv: 'A2A_BRIDGE_SECRET_X' } } } }, /protocol header/],
    ['only one OAuth endpoint', { agents: { a: { cardUrl: 'https://x', auth: { type: 'oauth', tokenEndpoint: 'https://as/token' } } } }, /both authorizationEndpoint and tokenEndpoint/],
    ['secret without client', { agents: { a: { cardUrl: 'https://x', auth: { type: 'oauth', clientSecretEnv: 'A2A_BRIDGE_SECRET_X' } } } }, /requires clientId/],
    ['unknown keys', { agents: { a: { cardUrl: 'https://x', script: 'rm -rf /' } } }, /script|Unrecognized/i],
    ['bad agent names', { agents: { '../escape': { cardUrl: 'https://x' } } }, /integration names/],
    ['unknown default', { default: 'nope', agents: { a: { cardUrl: 'https://x' } } }, /default agent "nope"/],
    ['no card or endpoint', { agents: { a: { description: 'x' } } }, /set url, cardUrl, endpoint, mcpTools or a preset/],
    ['no agents', { agents: {} }, /no integrations/],
    ['a plain http url', { agents: { a: { url: 'http://agent.example/mcp' } } }, /url: must be an https URL/],
    ['url with a card', { agents: { a: { url: 'https://agent.example', cardUrl: 'https://agent.example/card' } } }, /url replaces cardUrl, endpoint and mcpTools/],
    ['url with an endpoint', { agents: { a: { url: 'https://agent.example', endpoint: { url: 'https://agent.example/a2a', version: '1.0' } } } }, /url replaces/],
    ['url with MCP tools', { agents: { a: { url: 'https://agent.example', mcpTools: { url: 'https://agent.example/mcp' } } } }, /url replaces/],
    ['url with the Rovo preset', { agents: { a: { preset: 'rovo', url: 'https://agent.example' } } }, /url replaces/],
  ];

  it('takes one url to find the agent from', () => {
    const profile = parseProfiles({ agents: { auto: { url: 'https://mcp.example.com/apps/abc', streaming: true } } }).integrations.get('auto')!;
    assert.equal(profile.url, 'https://mcp.example.com/apps/abc');
    assert.equal(profile.cardUrl, undefined);
    assert.equal(profile.auth.type, 'oauth');
  });
  for (const [label, raw, pattern] of invalid) {
    it(`rejects ${label}`, () => assert.throws(() => parseProfiles(raw), pattern));
  }

  it('loads from a file, falling back to Rovo when it is missing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'a2a-profiles-'));
    try {
      assert.deepEqual([...(await loadProfiles(join(dir, 'missing.json'))).integrations.keys()], ['rovo']);
      const file = join(dir, 'agents.json');
      await writeFile(file, JSON.stringify({ agents: { helper: { cardUrl: 'https://helper.example/card' } } }));
      assert.equal((await loadProfiles(file)).defaultAgent, 'helper');
      await writeFile(file, '{ nope');
      await assert.rejects(loadProfiles(file), /not valid JSON/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reads secrets only from prefixed variables', () => {
    assert.equal(readSecret('A2A_BRIDGE_SECRET_KEY', { A2A_BRIDGE_SECRET_KEY: 's3cret' }), 's3cret');
    assert.throws(() => readSecret('A2A_BRIDGE_SECRET_KEY', {}), /is not set/);
    assert.throws(() => readSecret('HOME', { HOME: '/home/u' }), /A2A_BRIDGE_SECRET_/);
  });
});

describe('quirk resolution', () => {
  it('is off by default for other agents', () => {
    const p = resolveProfile('helper', { cardUrl: 'https://helper.example/card' });
    assert.equal(resolveQuirks(p).streamDeltasWithoutAppend, false);
  });

  it('comes from the Rovo preset or the profile, never from the host', () => {
    assert.equal(resolveQuirks(resolveProfile('r', { preset: 'rovo' })).streamDeltasWithoutAppend, true);
    // Rovo's own card URL without the preset is a plain A2A agent.
    assert.equal(resolveQuirks(resolveProfile('custom', { cardUrl: ROVO_CARD_URL })).streamDeltasWithoutAppend, false);
    const on = resolveProfile('custom', { cardUrl: 'https://helper.example/card', quirks: { streamDeltasWithoutAppend: true } });
    assert.equal(resolveQuirks(on).streamDeltasWithoutAppend, true);
    const off = resolveProfile('r', { preset: 'rovo', quirks: { streamDeltasWithoutAppend: false } });
    assert.equal(resolveQuirks(off).streamDeltasWithoutAppend, false);
  });
});

describe('site identity', () => {
  it('is set by the Rovo preset and nowhere else by default', () => {
    assert.equal(defaultProfiles().integrations.get('rovo')!.siteIdentity, 'atlassian');
    assert.equal(resolveProfile('helper', { cardUrl: 'https://helper.example/card' }).siteIdentity, undefined);
  });

  it('expands bare site names only with a hook', () => {
    const hooked = resolveProfile('a', { cardUrl: 'https://x.example/card', siteIdentity: 'atlassian', sites: ['abc'] });
    assert.deepEqual(hooked.sites, ['abc.atlassian.net']);
    const plain = resolveProfile('a', { cardUrl: 'https://x.example/card', sites: ['tenant.example.com'] });
    assert.deepEqual(plain.sites, ['tenant.example.com']);
    assert.throws(
      () => resolveProfile('a', { cardUrl: 'https://x.example/card', sites: ['abc'] }),
      /bare name such as "abc" needs "siteIdentity": "atlassian"/,
    );
  });

  it('is needed for {cloudId} endpoints', () => {
    const endpoint = { url: 'https://api.example.com/svc/{cloudId}/a2a', version: '1.0' as const };
    assert.throws(() => resolveProfile('a', { endpoint }), /\{cloudId\}.*siteIdentity/);
    assert.equal(resolveProfile('a', { endpoint, siteIdentity: 'atlassian' }).siteIdentity, 'atlassian');
  });

  it('rejects unknown kinds', () => {
    assert.throws(() => parseProfiles({ agents: { a: { cardUrl: 'https://x', siteIdentity: 'okta' } } }), /siteIdentity/);
  });
});

describe('connect', () => {
  const config = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: join(tmpdir(), 'a2a-connect-unused') });

  function recordingFetch(): { fetchFn: typeof fetch; calls: Array<{ url: string; headers: Headers }> } {
    const calls: Array<{ url: string; headers: Headers }> = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), headers: new Headers(init?.headers) });
      return Response.json({ jsonrpc: '2.0', id: 1, result: { id: 't', status: { state: 'completed' } } });
    }) as typeof fetch;
    return { fetchFn, calls };
  }

  it('uses a configured endpoint and a header secret without fetching a card', async () => {
    const { fetchFn, calls } = recordingFetch();
    const profile = resolveProfile('keyed', {
      endpoint: { url: 'https://agent.example/a2a', version: '1.0' },
      auth: { type: 'header', name: 'X-Api-Key', valueEnv: 'A2A_BRIDGE_SECRET_KEYED' },
    });
    const bridge = await connect(profile, config, fetchFn, { A2A_BRIDGE_SECRET_KEYED: 'k-123' });
    assert.equal(bridge.oauth, undefined);
    assert.equal(bridge.streaming, false);
    await bridge.client.getTask('t');
    assert.equal(calls.length, 1, 'no card or discovery requests');
    assert.equal(calls[0]!.url, 'https://agent.example/a2a');
    assert.equal(calls[0]!.headers.get('x-api-key'), 'k-123');
    assert.equal(calls[0]!.headers.get('authorization'), null);
    assert.equal(calls[0]!.headers.get('a2a-version'), '1.0');
  });

  it('fails clearly when a header secret is missing', async () => {
    const profile = resolveProfile('keyed', {
      endpoint: { url: 'https://agent.example/a2a', version: '0.3' },
      auth: { type: 'header', name: 'X-Api-Key', valueEnv: 'A2A_BRIDGE_SECRET_KEYED' },
    });
    await assert.rejects(connect(profile, config, recordingFetch().fetchFn, {}), /A2A_BRIDGE_SECRET_KEYED is not set/);
  });

  it('skips discovery when the OAuth endpoints are configured', async () => {
    const { fetchFn, calls } = recordingFetch();
    const profile = resolveProfile('forge', {
      endpoint: { url: 'https://api.atlassian.com/svc/jira/c/apps/a_e/a2a', version: '0.3' },
      auth: {
        type: 'oauth',
        clientId: 'abc',
        clientSecretEnv: 'A2A_BRIDGE_SECRET_FORGE',
        authorizationEndpoint: 'https://auth.atlassian.com/authorize',
        tokenEndpoint: 'https://auth.atlassian.com/oauth/token',
        scopes: ['read:agent:custom'],
      },
    });
    const bridge = await connect(profile, config, fetchFn, { A2A_BRIDGE_SECRET_FORGE: 'shh' });
    assert.equal(calls.length, 0);
    assert.equal(bridge.oauth?.as.issuer, 'https://auth.atlassian.com');
    assert.deepEqual(bridge.oauth?.as.scopes, ['read:agent:custom']);
  });
});
