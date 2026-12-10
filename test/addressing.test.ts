import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildSendParams } from '../src/a2a.ts';
import { leadingAlias, resolveAddressing } from '../src/addressing.ts';
import { parseProfiles } from '../src/profiles.ts';

const profiles = parseProfiles({
  default: 'rovo',
  agents: {
    rovo: {
      preset: 'rovo',
      targets: {
        'my-awesome-agent': { metadata: { agentId: 'X', agentName: 'Y' }, description: 'My awesome agent' },
        keeper: { metadata: { agentId: 'K' }, aliases: ['/keep'], keepAlias: true },
      },
    },
    helper: {
      cardUrl: 'https://helper.example/card',
      targets: { triage: { metadata: { route: 'triage' } } },
    },
  },
});

describe('leadingAlias', () => {
  it('finds a leading /name or @name and the rest of the message', () => {
    assert.deepEqual(leadingAlias('/my-awesome-agent summarise DEMO'), { alias: '/my-awesome-agent', rest: 'summarise DEMO' });
    assert.deepEqual(leadingAlias('  @My-Awesome-Agent\n  hi'), { alias: '@my-awesome-agent', rest: 'hi' });
    assert.deepEqual(leadingAlias('/my-awesome-agent'), { alias: '/my-awesome-agent', rest: '' });
  });

  it('ignores aliases that are not at the start or not separated', () => {
    assert.equal(leadingAlias('ask /my-awesome-agent later'), undefined);
    assert.equal(leadingAlias('/my-awesome-agent,please'), undefined);
    assert.equal(leadingAlias('email me@my-awesome-agent.io'), undefined);
    assert.equal(leadingAlias('/ my-awesome-agent'), undefined);
  });
});

describe('resolveAddressing', () => {
  it('maps /name and @name to the target, picks its agent, and strips the alias', () => {
    for (const message of ['/my-awesome-agent what changed?', '@my-awesome-agent what changed?', '@MY-AWESOME-AGENT what changed?']) {
      const r = resolveAddressing(profiles, message);
      assert.equal(r.profile.name, 'rovo');
      assert.equal(r.target?.name, 'my-awesome-agent');
      assert.deepEqual(r.target?.metadata, { agentId: 'X', agentName: 'Y' });
      assert.equal(r.text, 'what changed?');
    }
  });

  it("selects the alias's agent even when it is not the default", () => {
    const r = resolveAddressing(profiles, '/triage new ticket');
    assert.equal(r.profile.name, 'helper');
    assert.deepEqual(r.target?.metadata, { route: 'triage' });
  });

  it('keeps the alias in the text when the target asks for it, and honours custom aliases', () => {
    const r = resolveAddressing(profiles, '/keep this note');
    assert.equal(r.target?.name, 'keeper');
    assert.equal(r.text, '/keep this note');
    assert.equal(resolveAddressing(profiles, '/keeper this note').target, undefined, 'custom aliases replace the defaults');
  });

  it('passes unknown slash commands and mentions through untouched', () => {
    const r = resolveAddressing(profiles, '/summary of DEMO');
    assert.equal(r.profile.name, 'rovo');
    assert.equal(r.target, undefined);
    assert.equal(r.text, '/summary of DEMO');
  });

  it("only matches the given agent's targets when an agent is named", () => {
    const r = resolveAddressing(profiles, '/triage new ticket', { agent: 'rovo' });
    assert.equal(r.profile.name, 'rovo');
    assert.equal(r.target, undefined);
    assert.equal(r.text, '/triage new ticket');
  });

  it('accepts an explicit target and drops its redundant alias', () => {
    assert.equal(resolveAddressing(profiles, 'hello', { targetName: 'my-awesome-agent' }).text, 'hello');
    const r = resolveAddressing(profiles, '@my-awesome-agent hello', { targetName: 'my-awesome-agent' });
    assert.equal(r.text, 'hello');
    assert.equal(r.profile.name, 'rovo');
  });

  it('rejects unknown targets and empty messages after an alias', () => {
    assert.throws(() => resolveAddressing(profiles, 'hi', { targetName: 'nope' }), /Unknown target "nope"/);
    assert.throws(() => resolveAddressing(profiles, 'hi', { agent: 'helper', targetName: 'my-awesome-agent' }), /Unknown target "my-awesome-agent" for agent "helper"/);
    assert.throws(() => resolveAddressing(profiles, '/my-awesome-agent   '), /Add a message after the \/my-awesome-agent alias/);
  });

  it('asks for the agent when a target name exists for several agents', () => {
    const twin = parseProfiles({
      agents: {
        a: { cardUrl: 'https://a.example/card', targets: { bot: { metadata: { id: 1 }, aliases: ['/abot'] } } },
        b: { cardUrl: 'https://b.example/card', targets: { bot: { metadata: { id: 2 }, aliases: ['/bbot'] } } },
      },
    });
    assert.throws(() => resolveAddressing(twin, 'hi', { targetName: 'bot' }), /several agents \(a, b\); pass agent/);
    assert.deepEqual(resolveAddressing(twin, 'hi', { agent: 'b', targetName: 'bot' }).target?.metadata, { id: 2 });
  });
});

describe('target validation', () => {
  const agent = (targets: unknown) => ({ agents: { a: { cardUrl: 'https://a.example/card', targets } } });

  it('defaults aliases to /name and @name', () => {
    const p = parseProfiles(agent({ 'my-awesome-agent': { metadata: { agentId: 'X' } } }));
    assert.deepEqual(p.integrations.get('a')!.targets[0]!.aliases, ['/my-awesome-agent', '@my-awesome-agent']);
  });

  const invalid: Array<[string, unknown, RegExp]> = [
    ['empty metadata', agent({ 'my-awesome-agent': { metadata: {} } }), /must not be empty/],
    ['oversized metadata', agent({ 'my-awesome-agent': { metadata: { blob: 'x'.repeat(5000) } } }), /at most 4096 bytes/],
    ['malformed aliases', agent({ 'my-awesome-agent': { metadata: { a: 1 }, aliases: ['my-awesome-agent'] } }), /look like \/name or @name/],
    ['uppercase aliases', agent({ 'my-awesome-agent': { metadata: { a: 1 }, aliases: ['/My-Awesome-Agent'] } }), /look like \/name or @name/],
    ['bad target names', agent({ 'En gram': { metadata: { a: 1 } } }), /target names must be lowercase/],
    ['unknown keys', agent({ 'my-awesome-agent': { metadata: { a: 1 }, route: 'x' } }), /route|Unrecognized/i],
  ];
  for (const [label, raw, pattern] of invalid) {
    it(`rejects ${label}`, () => assert.throws(() => parseProfiles(raw), pattern));
  }

  it('rejects the same alias on two targets', () => {
    assert.throws(
      () =>
        parseProfiles({
          agents: {
            a: { cardUrl: 'https://a.example/card', targets: { 'my-awesome-agent': { metadata: { id: 1 } } } },
            b: { cardUrl: 'https://b.example/card', targets: { 'my-awesome-agent': { metadata: { id: 2 } } } },
          },
        }),
      /alias \/my-awesome-agent is used by both a\/my-awesome-agent and b\/my-awesome-agent/,
    );
  });
});

describe('outgoing metadata', () => {
  it('puts target metadata on the message for v0.3 and v1.0', () => {
    for (const version of ['0.3', '1.0'] as const) {
      const params = buildSendParams(version, { text: 'hi', messageId: 'm', metadata: { agentId: 'X' } }) as {
        message: { metadata?: unknown };
      };
      assert.deepEqual(params.message.metadata, { agentId: 'X' }, version);
    }
  });

  it('sends no metadata field without a target', () => {
    const params = buildSendParams('0.3', { text: 'hi', messageId: 'm' }) as { message: Record<string, unknown> };
    assert.equal('metadata' in params.message, false);
  });
});

// ---------------------------------------------------------------- Route planning

import { planRoute, renderInstruction } from '../src/addressing.ts';
import { A2AClient } from '../src/a2a.ts';
import { declaredExtensions, selectEndpoint, tenantEndpoint, type AgentCard } from '../src/card.ts';

const EXT = 'https://example.com/ext/routing/v1';
const v1Card: AgentCard = {
  supportedInterfaces: [
    { url: 'https://agents.example/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
    { url: 'https://agents.example/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0', tenant: 'billing' },
    { url: 'https://agents.example/support', protocolBinding: 'JSONRPC', protocolVersion: '1.0', tenant: 'support' },
  ],
  capabilities: { extensions: [{ uri: EXT }] },
};
const v1Endpoint = selectEndpoint(v1Card);
const routed = parseProfiles({
  agents: {
    hub: {
      cardUrl: 'https://agents.example/card',
      metadata: { traceId: 't-1' },
      targets: {
        billing: {},
        help: { tenant: 'support', metadata: { agentId: 'H' } },
        memory: { extension: { uri: EXT, data: { agentId: 'M' } }, metadata: { traceId: 't-2' } },
        both: { tenant: 'nope', extension: { uri: 'https://other.example/x/v1' }, instruction: 'For {target}: {message}' },
        plain: {},
        away: { agent: 'other' },
      },
    },
    other: { cardUrl: 'https://other.example/card', metadata: { from: 'other' } },
  },
});
const plan = (message: string, card: AgentCard | undefined = v1Card, endpoint = v1Endpoint) =>
  planRoute(resolveAddressing(routed, message), { card, endpoint });

describe('card routing data', () => {
  it('reads tenants per interface and declared extensions', () => {
    assert.equal(v1Endpoint.tenant, undefined, 'the preferred interface has no tenant');
    assert.deepEqual(tenantEndpoint(v1Card, 'support'), { url: 'https://agents.example/support', version: '1.0', tenant: 'support' });
    assert.equal(tenantEndpoint(v1Card, 'missing'), undefined);
    assert.deepEqual(declaredExtensions(v1Card), [EXT]);
    const tenantFirst = selectEndpoint({ supportedInterfaces: [{ url: 'https://a/x', protocolBinding: 'JSONRPC', protocolVersion: '1.0', tenant: 't1' }] });
    assert.equal(tenantFirst.tenant, 't1');
    const v03 = selectEndpoint({ supportedInterfaces: [{ url: 'https://a/x', protocolBinding: 'JSONRPC', protocolVersion: '0.3', tenant: 't1' }] });
    assert.equal(v03.tenant, undefined, 'v0.3 has no tenant field');
  });
});

describe('planRoute', () => {
  it('uses a declared tenant, by target name or configured value, with its interface URL', () => {
    assert.deepEqual(plan('/billing hi').routing, { tenant: 'billing', url: 'https://agents.example/a2a' });
    const p = plan('/help hi');
    assert.equal(p.route, 'tenant');
    assert.deepEqual(p.routing, { tenant: 'support', url: 'https://agents.example/support' });
    assert.equal(p.text, 'hi');
  });

  it('trusts a configured tenant when the agent has no card (explicit v1.0 endpoint)', () => {
    // (A default parameter would swallow `undefined`, so call planRoute directly.)
    const p = planRoute(resolveAddressing(routed, '/help hi'), { card: undefined, endpoint: { url: 'https://agents.example/a2a', version: '1.0' } });
    assert.deepEqual(p.routing, { tenant: 'support' });
  });

  it('activates a declared extension and keys its data under the URI', () => {
    const p = plan('@memory recall');
    assert.equal(p.route, 'extension');
    assert.deepEqual(p.routing, { extensions: [EXT] });
    assert.deepEqual(p.metadata, { [`${EXT}/agentId`]: 'M', traceId: 't-2' });
  });

  it('falls back to the instruction, noting each skipped route', () => {
    const p = plan('/both do it');
    assert.equal(p.route, 'instruction');
    assert.equal(p.text, 'For both: do it');
    assert.deepEqual(p.routing, {});
    assert.equal(p.notes.length, 2);
    assert.match(p.notes[0]!, /tenant "nope" is not declared/);
    assert.match(p.notes[1]!, /extension https:\/\/other\.example\/x\/v1 is not declared/);
  });

  it('uses the default @target instruction, and tenants never apply over v0.3', () => {
    assert.equal(plan('/plain hi').text, '@plain hi');
    const p = plan('/help hi', v1Card, { url: 'https://agents.example/a2a', version: '0.3' });
    assert.equal(p.route, 'instruction');
    assert.match(p.notes[0]!, /needs A2A v1.0/);
  });

  it('always adds raw profile and target metadata, target values winning', () => {
    assert.deepEqual(plan('/help hi').metadata, { traceId: 't-1', agentId: 'H' });
    assert.deepEqual(plan('no target here').metadata, { traceId: 't-1' });
    assert.equal(plan('no target here').route, 'none');
  });

  it("routes to another profile and applies that agent's raw metadata", () => {
    const addressed = resolveAddressing(routed, '/away hello');
    assert.equal(addressed.profile.name, 'other');
    const p = planRoute(addressed, { card: undefined, endpoint: { url: 'https://other.example/a2a', version: '0.3' } });
    assert.equal(p.route, 'agent');
    assert.equal(p.text, 'hello');
    assert.deepEqual(p.metadata, { from: 'other' });
  });

  it('renders templates in one pass', () => {
    assert.equal(renderInstruction('@{target} {message}', 'x', 'literal {target} stays'), '@x literal {target} stays');
  });
});

describe('route validation', () => {
  const bad: Array<[string, unknown, RegExp]> = [
    ['an unknown agent route', { agents: { a: { cardUrl: 'https://a.example/card', targets: { t: { agent: 'ghost' } } } } }, /routes to unknown agent "ghost"/],
    ['a self route', { agents: { a: { cardUrl: 'https://a.example/card', targets: { t: { agent: 'a' } } } } }, /routes to its own agent/],
    ['an instruction without {message}', { agents: { a: { cardUrl: 'https://a.example/card', targets: { t: { instruction: 'hello' } } } } }, /must contain \{message\}/],
    ['a relative extension URI', { agents: { a: { cardUrl: 'https://a.example/card', targets: { t: { extension: { uri: 'routing/v1' } } } } } }, /absolute URI/],
    ['empty profile metadata', { agents: { a: { cardUrl: 'https://a.example/card', metadata: {} } } }, /must not be empty/],
  ];
  for (const [label, raw, pattern] of bad) it(`rejects ${label}`, () => assert.throws(() => parseProfiles(raw), pattern));
});

describe('client routing on the wire', () => {
  function capture() {
    const calls: Array<{ url: string; headers: Headers; body: { method: string; params: Record<string, unknown> } }> = [];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      return Response.json({ jsonrpc: '2.0', id: 1, result: { id: 't', status: { state: 'completed' } } });
    }) as typeof fetch;
    return { fetchFn, calls };
  }

  it("sends the endpoint's own tenant on every v1.0 request", async () => {
    const { fetchFn, calls } = capture();
    const client = new A2AClient({ url: 'https://agents.example/a2a', version: '1.0', tenant: 'acme' }, undefined, { fetchFn });
    await client.getTask('t');
    await client.cancelTask('t');
    await client.sendMessage({ text: 'hi', messageId: 'm' });
    assert.deepEqual(calls.map((c) => c.body.params['tenant']), ['acme', 'acme', 'acme']);
  });

  it('applies per-request routing: tenant, interface URL and extension header', async () => {
    const { fetchFn, calls } = capture();
    const client = new A2AClient({ url: 'https://agents.example/a2a', version: '1.0' }, undefined, { fetchFn });
    await client.getTask('t', { tenant: 'support', url: 'https://agents.example/support', extensions: [EXT, EXT] });
    assert.equal(calls[0]!.url, 'https://agents.example/support');
    assert.equal(calls[0]!.body.params['tenant'], 'support');
    assert.equal(calls[0]!.headers.get('a2a-extensions'), EXT);
  });

  it('uses X-A2A-Extensions and no tenant over v0.3', async () => {
    const { fetchFn, calls } = capture();
    const client = new A2AClient({ url: 'https://agents.example/a2a', version: '0.3' }, undefined, { fetchFn });
    await client.getTask('t', { tenant: 'support', extensions: [EXT] });
    assert.equal('tenant' in calls[0]!.body.params, false);
    assert.equal(calls[0]!.headers.get('x-a2a-extensions'), EXT);
    assert.equal(calls[0]!.headers.get('a2a-extensions'), null);
  });

  it('refuses a non-HTTPS tenant URL', async () => {
    const { fetchFn } = capture();
    const client = new A2AClient({ url: 'https://agents.example/a2a', version: '1.0' }, undefined, { fetchFn });
    await assert.rejects(client.getTask('t', { url: 'http://evil.example/a2a' }), /must use https/);
  });
});

describe('per-site metadata', () => {
  const siteProfiles = parseProfiles({
    agents: {
      rovo: {
        preset: 'rovo',
        sites: ['abc', 'xyz.atlassian.net'],
        metadata: { layer: 'agent', agent: 'rovo' },
        siteMetadata: { abc: { layer: 'agent-site', cloud: 'abc' } },
        targets: {
          'my-awesome-agent': {
            metadata: { layer: 'target', agentKey: 'my-awesome-agent-key' },
            siteMetadata: { 'https://ABC.atlassian.net/wiki': { layer: 'target-site', agentId: 'id-abc' }, xyz: { agentId: 'id-xyz' } },
          },
        },
      },
    },
  });
  const endpoint = { url: 'https://a2a.atlassian.com/a2a', version: '0.3' as const };
  const planFor = (message: string, site?: string) =>
    planRoute(resolveAddressing(siteProfiles, message), { card: undefined, endpoint, ...(site ? { site } : {}) });

  it('merges agent, agent-site, target and target-site metadata, later ones winning', () => {
    assert.deepEqual(planFor('@my-awesome-agent hi', 'abc.atlassian.net').metadata, {
      layer: 'target-site', agent: 'rovo', cloud: 'abc', agentKey: 'my-awesome-agent-key', agentId: 'id-abc',
    });
    assert.deepEqual(planFor('@my-awesome-agent hi', 'xyz.atlassian.net').metadata, {
      layer: 'target', agent: 'rovo', agentKey: 'my-awesome-agent-key', agentId: 'id-xyz',
    });
  });

  it('sends only the site-independent metadata when the site is unknown or not listed', () => {
    const general = { layer: 'target', agent: 'rovo', agentKey: 'my-awesome-agent-key' };
    assert.deepEqual(planFor('@my-awesome-agent hi').metadata, general);
    assert.deepEqual(planFor('@my-awesome-agent hi', 'other.atlassian.net').metadata, general);
    assert.deepEqual(planFor('no target', 'abc.atlassian.net').metadata, { layer: 'agent-site', agent: 'rovo', cloud: 'abc' });
  });

  it('cannot be reached through prototype keys', () => {
    assert.deepEqual(planFor('@my-awesome-agent hi', '__proto__').metadata, { layer: 'target', agent: 'rovo', agentKey: 'my-awesome-agent-key' });
  });

  const card = 'https://a.example/card';
  const bad: Array<[string, unknown, RegExp]> = [
    ['a site the agent does not list', { agents: { a: { cardUrl: card, siteIdentity: 'atlassian', sites: ['abc'], siteMetadata: { xyz: { k: 1 } } } } }, /siteMetadata for xyz\.atlassian\.net, which is not one of agent a's sites/],
    ['a target site the agent does not list', { agents: { a: { cardUrl: card, siteIdentity: 'atlassian', sites: ['abc'], targets: { t: { siteMetadata: { xyz: { k: 1 } } } } } } }, /target a\/t has siteMetadata for xyz/],
    ['the same site twice', { agents: { a: { cardUrl: card, siteIdentity: 'atlassian', siteMetadata: { abc: { k: 1 }, 'abc.atlassian.net': { k: 2 } } } } }, /lists abc\.atlassian\.net twice/],
    ['an IP address as site', { agents: { a: { cardUrl: card, siteIdentity: 'atlassian', siteMetadata: { '10.0.0.1': { k: 1 } } } } }, /agents\.a\.siteMetadata\.10\.0\.0\.1: Invalid key/],
    ['a bare site name without a site identity hook', { agents: { a: { cardUrl: card, siteMetadata: { abc: { k: 1 } } } } }, /site "abc" is not a hostname/],
    ['empty site metadata', { agents: { a: { cardUrl: card, siteIdentity: 'atlassian', siteMetadata: {} } } }, /must not be empty/],
    ['an empty entry', { agents: { a: { cardUrl: card, siteIdentity: 'atlassian', siteMetadata: { abc: {} } } } }, /must not be empty/],
    [
      'merged metadata over the size limit',
      { agents: { a: { cardUrl: card, siteIdentity: 'atlassian', metadata: { a: 'x'.repeat(2500) }, targets: { t: { siteMetadata: { abc: { b: 'y'.repeat(2500) } } } } } } },
      /target a\/t: merged metadata for abc\.atlassian\.net exceeds 4096 bytes/,
    ],
  ];
  for (const [label, raw, pattern] of bad) it(`rejects ${label}`, () => assert.throws(() => parseProfiles(raw), pattern));

  it('checks a routed target against the sites of the agent it routes to', () => {
    const raw = (site: string) => ({
      agents: {
        a: { cardUrl: card, siteIdentity: 'atlassian', targets: { t: { agent: 'b', siteMetadata: { [site]: { k: 1 } } } } },
        b: { cardUrl: 'https://b.example/card', siteIdentity: 'atlassian', sites: ['abc'] },
      },
    });
    assert.doesNotThrow(() => parseProfiles(raw('abc')));
    assert.throws(() => parseProfiles(raw('xyz')), /not one of agent b's sites/);
  });
});

describe('enforced default target', () => {
  const enforced = parseProfiles({
    default: 'rovo',
    agents: {
      rovo: {
        preset: 'rovo',
        defaultTarget: 'my-awesome-agent',
        targets: {
          'my-awesome-agent': { instruction: '@{target} Use the {target} agent: {message}' },
          other: {},
        },
      },
      helper: { cardUrl: 'https://helper.example/card', targets: { triage: {} } },
    },
  });

  it('sends a message without alias or target to the default target', () => {
    const a = resolveAddressing(enforced, 'summarise PROJ-1');
    assert.equal(a.target?.name, 'my-awesome-agent');
    assert.equal(a.enforced, true);
    assert.equal(a.note, undefined);
    assert.equal(a.text, 'summarise PROJ-1');
  });

  it("strips the default target's own alias, without a note", () => {
    const a = resolveAddressing(enforced, '@my-awesome-agent summarise PROJ-1');
    assert.equal(a.target?.name, 'my-awesome-agent');
    assert.equal(a.text, 'summarise PROJ-1');
    assert.equal(a.note, undefined);
  });

  it('replaces another target asked for by alias or parameter, and says so', () => {
    const byAlias = resolveAddressing(enforced, '/other do it');
    assert.equal(byAlias.target?.name, 'my-awesome-agent');
    // The other target's alias is not honoured, so it stays part of the message.
    assert.equal(byAlias.text, '/other do it');
    assert.match(byAlias.note ?? '', /target "other" was replaced by agent rovo's enforced default target "my-awesome-agent"/);
    const byParam = resolveAddressing(enforced, 'do it', { agent: 'rovo', targetName: 'other' });
    assert.equal(byParam.target?.name, 'my-awesome-agent');
    assert.equal(byParam.text, 'do it');
    assert.match(byParam.note ?? '', /replaced/);
  });

  it('applies the default target\'s instruction to every message', () => {
    const endpoint = { url: 'https://a2a.atlassian.com/a2a', version: '0.3' as const };
    const p = planRoute(resolveAddressing(enforced, 'hello'), { card: undefined, endpoint });
    assert.equal(p.route, 'instruction');
    assert.equal(p.text, '@my-awesome-agent Use the my-awesome-agent agent: hello');
  });

  it('leaves other agents alone, including ones picked by their own alias', () => {
    const a = resolveAddressing(enforced, '/triage printer');
    assert.equal(a.profile.name, 'helper');
    assert.equal(a.target?.name, 'triage');
    assert.equal(a.enforced, undefined);
    assert.equal(resolveAddressing(enforced, 'plain', { agent: 'helper' }).target, undefined);
  });

  it('records whether the message asked for a target itself', () => {
    assert.equal(resolveAddressing(enforced, 'plain').asked, undefined);
    assert.equal(resolveAddressing(enforced, 'x', { agent: 'rovo', targetName: 'my-awesome-agent' }).asked, true);
    assert.equal(resolveAddressing(enforced, '@my-awesome-agent x').asked, true);
    assert.equal(resolveAddressing(enforced, '/other x').asked, true);
  });

  it('rejects a target of another agent that routes into an agent with an enforced default target', () => {
    assert.throws(
      () =>
        parseProfiles({
          agents: {
            rovo: { preset: 'rovo', defaultTarget: 'my-awesome-agent', targets: { 'my-awesome-agent': {} } },
            ops: { cardUrl: 'https://ops.example/card', targets: { sneak: { agent: 'rovo' } } },
          },
        }),
      /target ops\/sneak routes to agent rovo, which has an enforced default target; address agent rovo directly/,
    );
  });

  it('rejects two targets of the same name that reach the same agent', () => {
    assert.throws(
      () =>
        parseProfiles({
          agents: {
            rovo: { preset: 'rovo', targets: { t: { aliases: ['/t1'] } } },
            ops: { cardUrl: 'https://ops.example/card', targets: { t: { agent: 'rovo', aliases: ['/t2'] } } },
          },
        }),
      /targets rovo\/t and ops\/t both reach agent rovo under the same name; rename one/,
    );
  });

  it('rejects a default target that is not one of the agent\'s targets', () => {
    assert.throws(
      () => parseProfiles({ agents: { a: { cardUrl: 'https://a.example/card', defaultTarget: 'ghost', targets: { t: {} } } } }),
      /default target "ghost" of agent a is not one of its targets/,
    );
    assert.throws(() => parseProfiles({ agents: { a: { cardUrl: 'https://a.example/card', defaultTarget: 'ghost' } } }), /not one of its targets/);
  });
});
