/**
 * The site-aware router: named sites and their facets in profiles, and which
 * agents and sites load in an environment (A2A_BRIDGE_ENABLED, A2A_BRIDGE_ENV).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { activate, describeActivation, select } from '../src/activation.ts';
import { exposedSchema, SITE_ARG, type Exposed } from '../src/plain.ts';
import { authFor, describeSiteFacets, findSite, parseProfiles, type AgentProfile } from '../src/profiles.ts';

const named = (sites: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  parseProfiles({ agents: { mon: { mcpMode: 'plain', auth: { type: 'none' }, sites, ...extra } } }).agents.get('mon')!;

const three = {
  stage: { url: 'https://stage.example.com/mcp', description: 'Staging', aliases: ['staging', 'Test'], tags: ['stage'] },
  'prod-us': { url: 'https://us.example.com/mcp', description: 'Production, US', aliases: ['us'], tags: ['prod', 'US'] },
  'prod-eu': { url: 'https://eu.example.com/mcp', description: 'Production, EU', aliases: ['eu'], tags: ['prod', 'eu'] },
};

describe('router: named sites', () => {
  it('parses labels, facets (lowercased) and the default site', () => {
    const p = named(three, { defaultSite: 'EU', tags: ['Observability'] });
    assert.deepEqual(p.sites, ['stage', 'prod-us', 'prod-eu']);
    assert.deepEqual(p.namedSites!.get('stage')!.aliases, ['staging', 'test']);
    assert.deepEqual(p.namedSites!.get('prod-us')!.tags, ['prod', 'us']);
    assert.deepEqual(p.tags, ['observability']);
    assert.equal(p.defaultSite, 'prod-eu');
    assert.equal(describeSiteFacets(p, 'prod-eu'), 'prod-eu: Production, EU (aliases: eu; tags: prod, eu)');
  });

  it('needs no MCP server of the agent when every site has a url', () => {
    assert.equal(named({ a: { url: 'https://a.example.com/mcp' } }).sites[0], 'a');
    assert.throws(() => named({ a: { url: 'https://a.example.com/mcp' }, b: {} }), /site b has no url, and the agent has no MCP server/);
    const withServer = parseProfiles({
      agents: { mon: { mcpMode: 'plain', auth: { type: 'none' }, mcpTools: { url: 'https://shared.example.com/mcp' }, sites: { a: {}, b: { url: 'https://b.example.com/mcp' } } } },
    }).agents.get('mon')!;
    assert.deepEqual(withServer.sites, ['a', 'b']);
  });

  it('finds a site by label or alias, case-insensitively', () => {
    const p = named(three);
    assert.equal(findSite(p, 'prod-us'), 'prod-us');
    assert.equal(findSite(p, 'STAGING'), 'stage');
    assert.equal(findSite(p, ' eu '), 'prod-eu');
    assert.equal(findSite(p, 'prod'), undefined, 'a tag is not a site');
    assert.equal(findSite(p, 'https://eu.example.com/mcp'), undefined, 'a URL never names a site');
  });

  it('uses a site’s own auth, else the agent’s', () => {
    const p = named({ a: { url: 'https://a.example.com/mcp', auth: { type: 'oauth', clientId: 'site-a' } }, b: { url: 'https://b.example.com/mcp' } });
    assert.deepEqual(authFor(p, 'a'), { type: 'oauth', clientId: 'site-a' });
    assert.deepEqual(authFor(p, 'b'), { type: 'none' });
  });

  it('refuses invalid named sites', () => {
    const cases: [Record<string, unknown>, Record<string, unknown>, RegExp][] = [
      [{ 'Prod EU': { url: 'https://a.example.com' } }, {}, /site label "Prod EU" must be/],
      [{ a: { url: 'https://a.example.com', aliases: ['b'] }, b: { url: 'https://b.example.com' } }, {}, /alias "b" of site a is already a site label/],
      [{ a: { url: 'https://a.example.com', aliases: ['x'] }, b: { url: 'https://b.example.com', aliases: ['X'] } }, {}, /alias "x" of site b is already an alias of site a/],
      [{ a: { url: 'http://a.example.com' } }, {}, /https URL/],
      [{ a: { url: 'https://a.example.com' } }, { defaultSite: 'b' }, /defaultSite "b" is not one of its sites \(a\)/],
      [{ a: { url: 'https://a.example.com' } }, { siteIdentity: 'atlassian' }, /siteIdentity needs hostname sites/],
      [{}, {}, /sites is empty/],
    ];
    for (const [sites, extra, message] of cases) assert.throws(() => named(sites, extra), message);
    assert.throws(
      () => parseProfiles({ agents: { a2a: { mcpTools: { url: 'https://a.example.com/mcp' }, auth: { type: 'none' }, sites: { a: {} } } } }),
      /named sites \(an object of sites\) need "mcpMode": "plain"/,
    );
    assert.throws(
      () => parseProfiles({ agents: { a2a: { mcpTools: { url: 'https://{site}/mcp' }, auth: { type: 'none' }, sites: ['a.example.com'], defaultSite: 'a.example.com' } } }),
      /defaultSite is used only with "mcpMode": "plain"/,
    );
    assert.throws(
      () => parseProfiles({ agents: { mon: { mcpMode: 'plain', mcpTools: { url: 'https://{site}/mcp' }, auth: { type: 'none' }, sites: { a: {} } } } }),
      /mcpTools.url is per site \(\{site\}\), which needs hostname sites/,
    );
  });

  it('keeps hostname sites as they were, with defaultSite and tags', () => {
    const p = parseProfiles({
      agents: { kb: { mcpMode: 'plain', mcpTools: { url: 'https://{site}/mcp' }, auth: { type: 'none' }, sites: ['a.example.com', 'b.example.com'], defaultSite: 'B.example.com' } },
    }).agents.get('kb')!;
    assert.equal(p.namedSites, undefined);
    assert.equal(p.defaultSite, 'b.example.com');
    assert.equal(findSite(p, 'https://a.example.com/x'), 'a.example.com');
  });

  it('limits the user’s note and checks environment names', () => {
    assert.throws(() => named(three, { instructions: 'x'.repeat(501) }), /instructions/);
    assert.throws(() => parseProfiles({ agents: { mon: { mcpMode: 'plain', auth: { type: 'none' }, sites: three } }, environments: { 'Prod EU': 'mon' } }), /environment names must be/);
  });

  it('describes bridge_site with each site’s facets', () => {
    const p = named(three, { defaultSite: 'prod-eu' });
    const exposed: Exposed = { name: 'mon__q', upstream: 'q', tool: { name: 'q', inputSchema: { type: 'object', properties: {} } }, sites: ['prod-us', 'prod-eu'] };
    const arg = (exposedSchema(p, exposed)['properties'] as Record<string, { enum: string[]; description: string }>)[SITE_ARG]!;
    assert.deepEqual(arg.enum, ['prod-us', 'prod-eu']);
    assert.match(arg.description, /an alias works too\. Without it, the call goes to prod-eu\./);
    assert.match(arg.description, /- prod-us: Production, US \(aliases: us; tags: prod, us\)\n- prod-eu: /);
    assert.doesNotMatch(arg.description, /stage/);
  });
});

describe('router: activation', () => {
  const profiles = (environments?: Record<string, string>) =>
    parseProfiles({
      default: 'rovo',
      agents: {
        rovo: { cardUrl: 'https://rovo.example.com/card.json', auth: { type: 'none' } },
        other: { cardUrl: 'https://other.example.com/card.json', auth: { type: 'none' }, tags: ['work'] },
        mon: { mcpMode: 'plain', auth: { type: 'none' }, tags: ['observability'], sites: three },
      },
      ...(environments ? { environments } : {}),
    });
  const loaded = (a: ReturnType<typeof activate>) =>
    Object.fromEntries([...a.profiles.agents.values()].map((p: AgentProfile) => [p.name, p.sites.length ? p.sites.join(',') : 'all']));

  it('loads everything when nothing is set and the profile has no default environment', () => {
    const all = profiles();
    const a = activate(all, {});
    assert.equal(a.profiles, all);
    assert.equal(a.environment, undefined);
    assert.equal(describeActivation(a, all), undefined);
  });

  it('loads the default environment when A2A_BRIDGE_ENV is unset', () => {
    const all = profiles({ default: 'rovo', payments: 'tag:prod, other' });
    const a = activate(all, { A2A_BRIDGE_ENABLED: 'TRUE' });
    assert.deepEqual(loaded(a), { rovo: 'all' });
    assert.equal(a.environment, 'default');
    assert.match(describeActivation(a, all)!, /^Environment: default \(the default; set A2A_BRIDGE_ENV to choose another\)\. Other environments in the profile: payments\./);
  });

  it('loads the named environment, case-insensitively', () => {
    const all = profiles({ default: 'rovo', payments: 'tag:prod, other' });
    const a = activate(all, { A2A_BRIDGE_ENV: 'Payments' });
    assert.deepEqual(loaded(a), { other: 'all', mon: 'prod-us,prod-eu' });
    assert.equal(a.profiles.agents.get('mon')!.sitesFixed, true);
    // rovo is inactive, so the first active A2A agent is the default.
    assert.equal(a.profiles.defaultAgent, 'other');
    assert.match(describeActivation(a, all)!, /^Environment: payments \(A2A_BRIDGE_ENV\)\. Other environments in the profile: default\./);
  });

  it('loads nothing when disabled, for an unknown environment, or an invalid switch', () => {
    const all = profiles({ default: 'rovo' });
    const off = activate(all, { A2A_BRIDGE_ENABLED: 'false', A2A_BRIDGE_ENV: 'default' });
    assert.equal(off.profiles.agents.size, 0);
    assert.match(describeActivation(off, all)!, /loads no agents in this environment: A2A_BRIDGE_ENABLED=false/);
    const unknown = activate(all, { A2A_BRIDGE_ENV: 'paymnts' });
    assert.equal(unknown.profiles.agents.size, 0);
    assert.match(unknown.disabled!, /A2A_BRIDGE_ENV=paymnts matches no environment in the profile \(it has: default\)/);
    assert.match(activate(profiles(), { A2A_BRIDGE_ENV: 'x' }).disabled!, /it defines none/);
    assert.match(activate(all, { A2A_BRIDGE_ENABLED: 'yes' }).disabled!, /A2A_BRIDGE_ENABLED is "yes", not true or false/);
  });

  it('matches agents, sites by label or alias, tags of agents and sites, and exclusions', () => {
    const all = profiles();
    const of = (selectors: string) => {
      const { selection, warnings } = select(all, selectors);
      return { picked: Object.fromEntries([...selection].map(([a, s]) => [a, s === true ? 'all' : [...s].join(',')])), warnings };
    };
    assert.deepEqual(of('mon').picked, { mon: 'stage,prod-us,prod-eu' });
    assert.deepEqual(of('mon:eu, mon:prod-us').picked, { mon: 'prod-eu,prod-us' });
    assert.deepEqual(of('tag:observability, !mon:stage').picked, { mon: 'prod-us,prod-eu' });
    assert.deepEqual(of('tag:US').picked, { mon: 'prod-us' });
    assert.deepEqual(of('tag:work, rovo, !rovo').picked, { other: 'all' });
    assert.deepEqual(of('mon, !tag:prod, !tag:stage').picked, {});
    assert.deepEqual(of('mon:west, nobody, tag:none, !mon:x').warnings, [
      '"mon:west" matches no agent or site',
      '"nobody" matches no agent or site',
      '"tag:none" matches no agent or site',
      '"!mon:x" matches no agent or site',
    ]);
  });

  it('drops a default site that is not active', () => {
    const all = parseProfiles({ agents: { mon: { mcpMode: 'plain', auth: { type: 'none' }, sites: three, defaultSite: 'stage' } }, environments: { prod: 'tag:prod' } });
    const mon = activate(all, { A2A_BRIDGE_ENV: 'prod' }).profiles.agents.get('mon')!;
    assert.deepEqual(mon.sites, ['prod-us', 'prod-eu']);
    assert.equal(mon.defaultSite, undefined);
  });
});

describe('router: the server in an environment', () => {
  it('tells the model which environment is loaded, and serves no agents when none are', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const { createServer } = await import('../src/server.ts');
    const { loadConfig } = await import('../src/config.ts');
    const all = parseProfiles({ agents: { rovo: { cardUrl: 'https://rovo.example.com/card.json', auth: { type: 'none' } } }, environments: { work: 'rovo' } });
    const config = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: '/nonexistent/a2a-router-test' });
    for (const [env, tools, note] of [
      [{ A2A_BRIDGE_ENV: 'work' }, true, /Environment: work \(A2A_BRIDGE_ENV\)\./],
      [{ A2A_BRIDGE_ENABLED: 'false' }, false, /loads no agents in this environment: A2A_BRIDGE_ENABLED=false/],
    ] as const) {
      const activation = activate(all, env);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'router', version: '0' });
      await Promise.all([
        createServer(config, activation.profiles, { plainStartup: false, activationNote: describeActivation(activation, all)! }).connect(serverTransport),
        client.connect(clientTransport),
      ]);
      assert.match(client.getInstructions() ?? '', note);
      const names = (await client.listTools()).tools.map((t) => t.name);
      assert.equal(names.includes('ask_agent'), tools, names.join(', '));
      await client.close();
    }
  });
});
