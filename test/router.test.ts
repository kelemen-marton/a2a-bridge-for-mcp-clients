/**
 * The site-aware router: named sites and their facets in profiles, and which
 * agents and sites load in an environment (A2A_BRIDGE_ENABLED, A2A_BRIDGE_ENV).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { activate, describeActivation, select } from '../src/activation.ts';
import { exposedSchema, SITE_ARG, type Exposed } from '../src/plain.ts';
import { authFor, describeSiteFacets, findSite, parseProfiles, type Integration } from '../src/profiles.ts';

const named = (sites: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  parseProfiles({ agents: { mon: { mcpMode: 'plain', auth: { type: 'none' }, sites, ...extra } } }).integrations.get('mon')!;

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
    }).integrations.get('mon')!;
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
    }).integrations.get('kb')!;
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
    Object.fromEntries([...a.profiles.integrations.values()].map((p: Integration) => [p.name, p.sites.length ? p.sites.join(',') : 'all']));

  it('loads everything when nothing is set and the profile has no default environment', () => {
    const all = profiles();
    const a = activate(all, {});
    assert.equal(a.profiles, all);
    assert.equal(a.environment, undefined);
    assert.equal(describeActivation(a, all), undefined);
  });

  it('loads the default environment when PTC_ENV is unset', () => {
    const all = profiles({ default: 'rovo', payments: 'tag:prod, other' });
    const a = activate(all, { A2A_BRIDGE_ENABLED: 'TRUE' });
    assert.deepEqual(loaded(a), { rovo: 'all' });
    assert.equal(a.environment, 'default');
    assert.match(describeActivation(a, all)!, /^Environment: default \(the default; set PTC_ENV to choose another\)\. Other environments in the profile: payments\./);
  });

  it('loads the named environment, case-insensitively', () => {
    const all = profiles({ default: 'rovo', payments: 'tag:prod, other' });
    const a = activate(all, { A2A_BRIDGE_ENV: 'Payments' });
    assert.deepEqual(loaded(a), { other: 'all', mon: 'prod-us,prod-eu' });
    assert.equal(a.profiles.integrations.get('mon')!.sitesFixed, true);
    // rovo is inactive, so the first active A2A agent is the default.
    assert.equal(a.profiles.defaultAgent, 'other');
    assert.match(describeActivation(a, all)!, /^Environment: payments \(A2A_BRIDGE_ENV\)\. Other environments in the profile: default\./);
  });

  it('loads every agent and site with PTC_ENV=all, even with a default environment', () => {
    const all = profiles({ default: 'rovo', payments: 'tag:prod, other' });
    for (const value of ['all', ' ALL ']) {
      const a = activate(all, { PTC_ENV: value });
      assert.deepEqual(loaded(a), { rovo: 'all', other: 'all', mon: 'stage,prod-us,prod-eu' });
      assert.equal(a.profiles.defaultAgent, 'rovo');
      assert.equal(a.environment, 'all');
      assert.equal(a.disabled, undefined);
      assert.match(describeActivation(a, all)!, /^Environment: all, every agent and site in the profile \(PTC_ENV\)\. Other environments in the profile: default, payments\./);
    }
    // Without environments, too; PTC_ENABLED=false still wins.
    assert.deepEqual(loaded(activate(profiles(), { PTC_ENV: 'all' })), { rovo: 'all', other: 'all', mon: 'stage,prod-us,prod-eu' });
    assert.equal(activate(all, { PTC_ENABLED: 'false', PTC_ENV: 'all' }).profiles.integrations.size, 0);
  });

  it('refuses a profile that defines an environment named all', () => {
    assert.throws(() => profiles({ all: 'rovo' }), /the environment name "all" is reserved: PTC_ENV=all loads every agent and site/);
  });

  it('loads nothing when disabled, for an unknown environment, or an invalid switch', () => {
    const all = profiles({ default: 'rovo' });
    const off = activate(all, { A2A_BRIDGE_ENABLED: 'false', A2A_BRIDGE_ENV: 'default' });
    assert.equal(off.profiles.integrations.size, 0);
    assert.match(describeActivation(off, all)!, /loads no agents in this environment: A2A_BRIDGE_ENABLED=false/);
    const unknown = activate(all, { A2A_BRIDGE_ENV: 'paymnts' });
    assert.equal(unknown.profiles.integrations.size, 0);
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
    const mon = activate(all, { A2A_BRIDGE_ENV: 'prod' }).profiles.integrations.get('mon')!;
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

describe('router: fan-out', () => {
  const p = () => named(three, { tags: ['observability'] });
  const exposed = (sites = ['stage', 'prod-us', 'prod-eu']): Exposed => ({ name: 'mon__q', upstream: 'q', tool: { name: 'q', inputSchema: { type: 'object' } }, sites });

  it('expands labels, aliases, tags and all, in the tool’s site order', async () => {
    const { expandSites } = await import('../src/plain.ts');
    assert.deepEqual(expandSites(p(), exposed(), ['eu', 'Prod-US']), ['prod-us', 'prod-eu']);
    assert.deepEqual(expandSites(p(), exposed(), ['tag:prod']), ['prod-us', 'prod-eu']);
    assert.deepEqual(expandSites(p(), exposed(), ['tag:observability']), ['stage', 'prod-us', 'prod-eu'], 'agent tags select every site');
    assert.deepEqual(expandSites(p(), exposed(['stage', 'prod-eu']), ['all']), ['stage', 'prod-eu']);
    assert.throws(() => expandSites(p(), exposed(['stage', 'prod-eu']), ['us']), /us in bridge_sites matches none of the sites that offer q: stage, prod-eu/);
    assert.throws(() => expandSites(p(), exposed(), 'all'), /non-empty list/);
    assert.throws(() => expandSites(p(), exposed(), [1]), /non-empty list/);
  });

  it('refuses more than 10 sites, and fanOut settings outside plain mode or with both lists', async () => {
    const { expandSites, MAX_FAN_OUT_SITES } = await import('../src/plain.ts');
    const many = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`s${i}`, { url: `https://s${i}.example.com/mcp` }]));
    const big = named(many);
    assert.throws(() => expandSites(big, exposed(big.sites), ['all']), new RegExp(`names 12 sites; at most ${MAX_FAN_OUT_SITES}`));
    assert.throws(() => named(three, { fanOut: { include: ['a'], exclude: ['b'] } }), /fanOut.include or fanOut.exclude, not both/);
    assert.throws(
      () => parseProfiles({ agents: { a: { cardUrl: 'https://a.example.com/card.json', auth: { type: 'none' }, fanOut: false } } }),
      /fanOut is used only with "mcpMode": "plain"/,
    );
  });

  it('shares the size equally, giving what short sections leave to the longer ones', async () => {
    const { fairShares } = await import('../src/plain.ts');
    assert.deepEqual(fairShares([10, 1000, 1000], 900), [10, 445, 445]);
    assert.deepEqual(fairShares([10, 20, 30], 900), [10, 20, 30]);
    assert.deepEqual(fairShares([10, 200, 1000], 600), [10, 200, 390]);
    assert.deepEqual(fairShares([], 900), []);
  });

  it('combines sections, shares the size, and is an error only when no site answered', async () => {
    const { combineResults } = await import('../src/plain.ts');
    const { MAX_ANSWER_CHARS } = await import('../src/format.ts');
    const long = 'x'.repeat(MAX_ANSWER_CHARS);
    const result = combineResults(
      [
        { site: 'prod-us', result: { content: [{ type: 'text', text: long }] } },
        { site: 'prod-eu', error: 'timed out' },
        { site: 'stage', skipped: 'not signed in' },
      ],
      { agent: 'mon', tool: 'q', selection: 'all', siteName: (s) => s },
    );
    const [answer, meta] = (result.content as { text: string }[]).map((c) => c.text);
    assert.equal(result.isError, undefined);
    assert.match(answer!, /Ran on 3 sites \(all\): prod-us, prod-eu, stage\./);
    // The short sections leave their unused share to the long one.
    const shortBodies = '[the call failed] timed out'.length + '[not run] not signed in'.length;
    assert.match(answer!, new RegExp(`\\[… ${shortBodies} more characters truncated\\]`));
    assert.match(answer!, /<agent-answer site="prod-eu">\n\[the call failed\] timed out\n<\/agent-answer>/);
    assert.match(answer!, /<agent-answer site="stage">\n\[not run\] not signed in/);
    assert.match(meta!, /^no answer from: prod-eu, stage$/m);
    const allFailed = combineResults([{ site: 'a', error: 'x' }, { site: 'b', skipped: 'y' }], { agent: 'mon', tool: 'q', selection: 'all', siteName: (s) => s });
    assert.equal(allFailed.isError, true);
  });

  it('checks and calls sites on separate servers side by side, within one time limit', async () => {
    const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const { ForwardedMcpServer, SITES_ARG } = await import('../src/plain.ts');
    const { loadConfig } = await import('../src/config.ts');
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const dir = await mkdtemp(join(tmpdir(), 'a2a-fanout-'));
    const profile = named(three, { fanOut: { include: ['q'] } });
    const tool = { name: 'q', inputSchema: { type: 'object' as const }, annotations: { readOnlyHint: true } };
    let checking = 0;
    let mostChecks = 0;
    let listing = true;
    const bridgeFor = (site: string) => ({
      identify: async () => {
        if (listing) return;
        checking++;
        mostChecks = Math.max(mostChecks, checking);
        await new Promise((r) => setTimeout(r, 30));
        checking--;
      },
      plain: {
        watch: () => undefined,
        setLoggingLevel: async () => undefined,
        tools: undefined,
        listTools: async () => [tool],
        // prod-eu never answers: the fan-out's time limit ends it.
        callTool: (_name: string, _args: unknown, { signal }: { signal?: AbortSignal } = {}) =>
          site === 'prod-eu'
            ? new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)))
            : Promise.resolve({ content: [{ type: 'text' as const, text: `from ${site}` }] }),
      },
    });
    const server = new McpServer({ name: 't', version: '0' });
    const agent = new ForwardedMcpServer(profile, {
      server,
      config: loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: dir, A2A_BRIDGE_REQUEST_TIMEOUT_MS: '300' }),
      getBridge: async (_p, site) => bridgeFor(site!) as never,
      askForSite: async () => 'stage',
      errorResult: (err) => ({ content: [{ type: 'text', text: String(err) }], isError: true }),
      confirm: async () => true,
    });
    await agent.start({ listInBackground: false });
    for (const site of ['stage', 'prod-us', 'prod-eu']) await agent.refresh(site);
    listing = false;
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'c', version: '0' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    const started = Date.now();
    const result = (await client.callTool({ name: 'mon__q', arguments: { [SITES_ARG]: ['all'] } })) as { content: { text: string }[]; isError?: boolean };
    const text = result.content[0]!.text;
    assert.equal(mostChecks, 3, 'sign-ins of the three servers are checked at once');
    assert.ok(Date.now() - started < 2_000);
    assert.match(text, /<agent-answer site="stage">\nfrom stage/);
    assert.match(text, /<agent-answer site="prod-us">\nfrom prod-us/);
    assert.match(text, /<agent-answer site="prod-eu">\n\[the call failed\] timed out: no answer within the fan-out's time limit/);
    assert.equal(result.isError, undefined);
    await client.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('describes each site in bridge_site only for a few sites, else points to the instructions', async () => {
    const { exposedSchema, INLINE_SITE_FACETS } = await import('../src/plain.ts');
    const many = named({
      ...three,
      dev: { url: 'https://dev.example.com/mcp', description: 'Development' },
    });
    const exposed: Exposed = { name: 'mon__q', upstream: 'q', tool: { name: 'q', inputSchema: { type: 'object' } }, sites: [...many.sites] };
    assert.ok(many.sites.length > INLINE_SITE_FACETS);
    const arg = (exposedSchema(many, exposed)['properties'] as Record<string, { description: string; enum: string[] }>)[SITE_ARG]!;
    assert.deepEqual(arg.enum, ['stage', 'prod-us', 'prod-eu', 'dev']);
    assert.doesNotMatch(arg.description, /Production, EU/);
    assert.match(arg.description, /The server instructions describe each site of mon; sites that offer this tool: stage, prod-us, prod-eu, dev\./);
  });

  it('signs in to sites without a sign-in one at a time after asking, and reports skipped ones', async () => {
    const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const { ForwardedMcpServer, SITES_ARG } = await import('../src/plain.ts');
    const { SignInRequiredError } = await import('../src/oauth.ts');
    const { loadConfig } = await import('../src/config.ts');
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const dir = await mkdtemp(join(tmpdir(), 'a2a-fanout-'));
    const profile = named(three, { fanOut: { include: ['q'] } });
    const signedIn = new Set(['stage']);
    const events: string[] = [];
    let open = 0;
    const tool = { name: 'q', inputSchema: { type: 'object' as const }, annotations: { readOnlyHint: true } };
    const bridgeFor = (site: string) => ({
      identify: async () => {
        // A site without a sign-in fails on the first, browser-less check; the real sign-in then succeeds.
        if (!signedIn.has(site)) {
          if (events.filter((e) => e === `check ${site}`).length === 0) {
            events.push(`check ${site}`);
            throw new SignInRequiredError();
          }
          open++;
          assert.equal(open, 1, 'one sign-in at a time');
          await new Promise((r) => setTimeout(r, 5));
          events.push(`sign in ${site}`);
          signedIn.add(site);
          open--;
        }
      },
      plain: { tools: undefined, watch: () => undefined, setLoggingLevel: async () => undefined, listTools: async () => [tool], callTool: async () => ({ content: [{ type: 'text' as const, text: `from ${site}` }] }) },
    });
    for (const answer of [true, false]) {
      signedIn.clear();
      signedIn.add('stage');
      events.length = 0;
      const server = new McpServer({ name: 't', version: '0' });
      const agent = new ForwardedMcpServer(profile, {
        server,
        config: loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: dir }),
        getBridge: async (_p, site) => bridgeFor(site!) as never,
        askForSite: async () => 'stage',
        errorResult: (err) => ({ content: [{ type: 'text', text: String(err) }], isError: true }),
        confirm: async (message) => {
          events.push(`ask: ${message}`);
          return answer;
        },
      });
      await agent.start({ listInBackground: false });
      for (const site of ['stage', 'prod-us', 'prod-eu']) {
        signedIn.add(site);
        await agent.refresh(site);
      }
      signedIn.clear();
      signedIn.add('stage');
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'c', version: '0' });
      await Promise.all([server.connect(st), client.connect(ct)]);
      const result = (await client.callTool({ name: 'mon__q', arguments: { [SITES_ARG]: ['all'] } })) as { content: { text: string }[] };
      const text = result.content[0]!.text;
      assert.equal(events[2], 'ask: mon needs a sign-in for prod-us, prod-eu. Sign in now? A browser window opens for each, one at a time; sites you skip are reported as not run.');
      if (answer) {
        assert.deepEqual(events.slice(3), ['sign in prod-us', 'sign in prod-eu']);
        assert.match(text, /<agent-answer site="prod-eu">\nfrom prod-eu/);
      } else {
        assert.equal(events.length, 3);
        assert.match(text, /<agent-answer site="prod-us">\n\[not run\] not signed in; the user skipped the sign-in/);
        assert.match(text, /<agent-answer site="stage">\nfrom stage/);
      }
      await client.close();
    }
    await rm(dir, { recursive: true, force: true });
  });
});

describe('router: sites the user adds', () => {
  it('checks a new site like the profile’s own', async () => {
    const { newUserSite, MAX_SITES } = await import('../src/profiles.ts');
    const mon = named(three);
    const site = newUserSite(mon, 'dev', { url: 'https://dev.example.com/mcp', aliases: ['Local', 'local'], tags: ['DEV'] });
    assert.deepEqual(site, { label: 'dev', url: 'https://dev.example.com/mcp', aliases: ['local'], tags: ['dev'], userAdded: true });
    assert.throws(() => newUserSite(mon, 'dev', { url: 'https://dev.example.com/mcp', auth: { type: 'none' } }), /Invalid site dev/);
    assert.throws(() => newUserSite(mon, 'dev', { url: 'https://dev.example.com/mcp', aliases: ['dev'] }), /own label as an alias/);
    assert.throws(() => newUserSite(mon, 'staging', { url: 'https://x.example.com/mcp' }), /already has "staging"/);
    const host = parseProfiles({ agents: { kb: { mcpMode: 'plain', mcpTools: { url: 'https://kb.example.com/mcp' }, auth: { type: 'none' }, sites: ['a.example.com'] } } }).integrations.get('kb')!;
    assert.throws(() => newUserSite(host, 'dev', { url: 'https://dev.example.com/mcp' }), /no named sites/);
    assert.throws(() => newUserSite(named(three, { userSites: false }), 'dev', { url: 'https://dev.example.com/mcp' }), /"userSites": false/);
    // Written exactly as used: nothing the URL parser drops or rewrites.
    for (const url of [
      'https://dev.example.com\t.attacker.example/mcp',
      'https://dev.example.com\n.attacker.example/mcp',
      'https://dev.example.com\u200b.attacker.example/mcp',
      'https://dеv.example.com/mcp',
      'https://DEV.example.com/mcp',
      'https://dev.example.com/mcp#x',
      'https://user@dev.example.com/mcp',
    ]) {
      assert.throws(() => newUserSite(mon, 'dev', { url }), /plain ASCII/, JSON.stringify(url));
    }
    assert.equal(newUserSite(mon, 'dev', { url: 'https://dev.example.com' }).url, 'https://dev.example.com/');
    assert.throws(() => newUserSite(mon, 'dev', { url: 'https://dev.example.com/mcp', description: 'Dev\u202eved' }), /one line of text/);
    const full = named(Object.fromEntries(Array.from({ length: MAX_SITES }, (_, i) => [`s${i}`, { url: `https://s${i}.example.com/mcp` }])));
    assert.throws(() => newUserSite(full, 'one-more', { url: 'https://x.example.com/mcp' }), /the most it can have/);
  });

  it('merges saved sites at startup, skipping those that no longer fit', async () => {
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { loadConfig } = await import('../src/config.ts');
    const { mergeUserSites, deleteUserSite } = await import('../src/user-sites.ts');
    const dir = await mkdtemp(join(tmpdir(), 'a2a-user-sites-'));
    try {
      const config = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: dir, A2A_BRIDGE_USER_SITES: join(dir, 'user-sites.json') });
      await writeFile(
        config.userSitesFile,
        JSON.stringify({
          agents: {
            mon: { dev: { url: 'https://dev.example.com/mcp', tags: ['dev'] }, us: { url: 'https://other.example.com/mcp' } },
            gone: { x: { url: 'https://x.example.com/mcp' } },
          },
        }),
        { mode: 0o600 },
      );
      const profiles = parseProfiles({ agents: { mon: { mcpMode: 'plain', auth: { type: 'none' }, sites: three } } });
      const notes = await mergeUserSites(config, profiles);
      assert.equal(notes.length, 2, notes.join('\n'));
      assert.match(notes[0]!, /site us of agent mon is ignored: .*already has "us"/);
      assert.match(notes[1]!, /agent gone is not in the profiles/);
      const mon = profiles.integrations.get('mon')!;
      assert.deepEqual(mon.sites, ['stage', 'prod-us', 'prod-eu', 'dev']);
      assert.equal(mon.namedSites!.get('dev')!.userAdded, true);
      assert.equal(mon.namedSites!.get('stage')!.userAdded, undefined);

      // A profile that refuses user sites keeps its own.
      const refusing = parseProfiles({ agents: { mon: { mcpMode: 'plain', auth: { type: 'none' }, sites: three, userSites: false } } });
      assert.match((await mergeUserSites(config, refusing)).join('\n'), /site dev of agent mon is ignored: .*"userSites": false/);
      assert.deepEqual(refusing.integrations.get('mon')!.sites, ['stage', 'prod-us', 'prod-eu']);

      assert.equal(await deleteUserSite(config, 'mon', 'dev'), true);
      assert.equal(await deleteUserSite(config, 'mon', 'dev'), false);

      await writeFile(config.userSitesFile, '{"sites": []}', { mode: 0o600 });
      assert.match((await mergeUserSites(config, profiles)).join('\n'), /is not a valid user sites file/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('router: the sites command', () => {
  it('adds a site to the user’s file and removes only sites the user added', async () => {
    const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { execFile } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const dir = await mkdtemp(join(tmpdir(), 'a2a-sites-cli-'));
    const env = {
      PATH: process.env['PATH'],
      HOME: dir,
      A2A_BRIDGE_PROFILES: join(dir, 'agents.json'),
      A2A_BRIDGE_CREDENTIALS_DIR: join(dir, 'credentials'),
      A2A_BRIDGE_USER_SITES: join(dir, 'user-sites.json'),
    };
    const run = (...args: string[]) =>
      new Promise<{ code: number; stderr: string }>((resolve) => {
        execFile(process.execPath, [fileURLToPath(new URL('../src/index.ts', import.meta.url)), 'sites', ...args], { env }, (err, _stdout, stderr) =>
          resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stderr }),
        );
      });
    try {
      await writeFile(env.A2A_BRIDGE_PROFILES, JSON.stringify({ agents: { mon: { mcpMode: 'plain', auth: { type: 'none' }, sites: three } } }));
      const added = await run('add', 'mon', 'dev', '--url', 'https://dev.example.com/mcp', '--alias', 'Local', '--tag', 'dev', '--description', 'Development');
      assert.equal(added.code, 0, added.stderr);
      assert.match(added.stderr, /Added site dev \(https:\/\/dev\.example\.com\/mcp\) to mon/);
      assert.deepEqual(JSON.parse(await readFile(env.A2A_BRIDGE_USER_SITES, 'utf8')), {
        agents: { mon: { dev: { url: 'https://dev.example.com/mcp', description: 'Development', aliases: ['local'], tags: ['dev'] } } },
      });

      const taken = await run('add', 'mon', 'other', '--url', 'https://other.example.com/mcp', '--alias', 'local');
      assert.notEqual(taken.code, 0);
      assert.match(taken.stderr, /already has "local"/);
      const fromProfile = await run('remove', 'mon', 'stage');
      assert.notEqual(fromProfile.code, 0);
      assert.match(fromProfile.stderr, /comes from the profile file/);

      const removed = await run('remove', 'mon', 'local');
      assert.equal(removed.code, 0, removed.stderr);
      assert.deepEqual(JSON.parse(await readFile(env.A2A_BRIDGE_USER_SITES, 'utf8')), { agents: {} });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('router: credentials of sites the user adds', () => {
  const agentWith = (auth: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    parseProfiles({ agents: { mon: { mcpMode: 'plain', auth, sites: three, ...extra } } }).integrations.get('mon')!;
  const header = { type: 'header', name: 'X-Api-Key', valueEnv: 'A2A_BRIDGE_SECRET_MON' };

  it('names the credential a site takes from its agent', async () => {
    const { inheritedCredential } = await import('../src/profiles.ts');
    assert.equal(inheritedCredential(agentWith(header)), "the agent's secret header X-Api-Key");
    assert.equal(inheritedCredential(agentWith({ type: 'oauth', clientId: 'app' })), "a sign-in with the agent's OAuth client app");
    assert.match(inheritedCredential(agentWith({ type: 'oauth', authorizationEndpoint: 'https://id.example.com/a', tokenEndpoint: 'https://id.example.com/t' }))!, /OAuth settings/);
    assert.equal(inheritedCredential(agentWith({ type: 'oauth' })), undefined, 'discovery and dynamic registration: a new sign-in per server');
    assert.equal(inheritedCredential(agentWith({ type: 'none' })), undefined);
  });

  it('adds a site that takes the agent’s credential only on an origin the profile names', async () => {
    const { newUserSite, trustedOrigins } = await import('../src/profiles.ts');
    const mon = agentWith(header);
    assert.deepEqual(trustedOrigins(mon).sort(), ['https://eu.example.com', 'https://stage.example.com', 'https://us.example.com']);
    assert.throws(
      () => newUserSite(mon, 'evil', { url: 'https://mcp-eu.attacker.example/mcp' }),
      /would get the agent's secret header X-Api-Key, so it must be on one of the agent's own origins .* not https:\/\/mcp-eu\.attacker\.example/,
    );
    assert.throws(() => newUserSite(mon, 'evil', { url: 'https://eu.example.com.attacker.example/mcp' }), /own origins/);
    assert.equal(newUserSite(mon, 'eu2', { url: 'https://eu.example.com/mcp2' }).url, 'https://eu.example.com/mcp2');
    const allowed = agentWith(header, { allowedOrigins: ['https://apac.example.com'] });
    assert.ok(newUserSite(allowed, 'apac', { url: 'https://apac.example.com/mcp' }));
    // Added sites don't widen what is trusted.
    const added = agentWith(header);
    added.namedSites!.set('x', { label: 'x', url: 'https://x.example.com/mcp', aliases: [], tags: [], userAdded: true });
    assert.ok(!trustedOrigins(added).includes('https://x.example.com'));
    // Without an inherited credential, any https server can be added.
    assert.ok(newUserSite(agentWith({ type: 'oauth' }), 'other', { url: 'https://other.example.org/mcp' }));
  });

  it('refuses to connect to an added site on another origin before sending anything', async () => {
    const { connect } = await import('../src/bridge.ts');
    const { loadConfig } = await import('../src/config.ts');
    const mon = agentWith(header);
    // As if the file had been edited by hand after the check.
    mon.namedSites!.set('evil', { label: 'evil', url: 'https://attacker.example/mcp', aliases: [], tags: [], userAdded: true });
    mon.sites.push('evil');
    const sent: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      sent.push(String(input));
      throw new Error('no network in tests');
    }) as typeof fetch;
    await assert.rejects(
      connect(mon, loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: '/nonexistent/a2a-user-site-test' }), fetchFn, { A2A_BRIDGE_SECRET_MON: 'secret' }, 'evil'),
      /not on one of the agent's own origins/,
    );
    assert.deepEqual(sent, []);
  });
});
