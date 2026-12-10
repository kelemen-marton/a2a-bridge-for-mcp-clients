/**
 * Finding an agent from one URL: static card probes (step 1), A2A tools found
 * over MCP (step 2), the binding a card names (step 3), and the rules that
 * keep a card from moving credentials.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it, mock } from 'node:test';
import { sendAndWait } from '../src/a2a.ts';
import { connect } from '../src/bridge.ts';
import type { AgentCard } from '../src/card.ts';
import { loadConfig } from '../src/config.ts';
import { bindingFromCard, confirmMcpCard, findStaticCard, MCP_TOOLS_EXTENSION, mcpToolsBinding, staticCardUrls } from '../src/discovery.ts';
import type { FetchFn } from '../src/http.ts';
import { DiscoveryError, findToolBindings, McpToolsClient, toolNames } from '../src/mcp-tools.ts';
import { parseProfiles } from '../src/profiles.ts';
import { ATLASSIAN_SITES } from '../src/sites.ts';
import { startMcpToolsAgent, TOOL_PREFIX, TOOL_SUFFIX, type McpToolsAgent } from './fixtures/mcp-tools-agent.ts';
import { startStaticCardServer, type StaticCardServer } from './fixtures/static-card-server.ts';

const TOOLS = toolNames(TOOL_PREFIX, TOOL_SUFFIX);
const fast = { sleep: async () => {}, pollIntervalMs: 1, timeoutMs: 10_000 };

let logged = '';
before(() => {
  mock.method(console, 'error', (...args: unknown[]) => {
    logged += `${args.join(' ')}\n`;
  });
});
after(() => mock.restoreAll());

/** A fetch that answers from a table of URL -> response factory; anything else is a 404. */
function table(routes: Record<string, () => Response | Promise<Response>>) {
  const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, init });
    const route = routes[url];
    return route ? route() : new Response('Not found', { status: 404 });
  }) as FetchFn;
  return { fetchFn, seen };
}
const json = (value: unknown, type = 'application/json') => () => new Response(JSON.stringify(value), { headers: { 'content-type': type } });

const extension = (params: Record<string, unknown>) => ({ capabilities: { extensions: [{ uri: MCP_TOOLS_EXTENSION, required: false, params }] } });
const jsonRpcCard = (url: string): AgentCard => ({ name: 'Agent', supportedInterfaces: [{ url, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }] });

describe('discovery: static card URLs', () => {
  it('looks under the URL, never at the origin of a URL with a path', () => {
    assert.deepEqual(staticCardUrls('https://mcp.example.com/apps/abc'), [
      'https://mcp.example.com/apps/abc/.well-known/agent-card.json',
      'https://mcp.example.com/apps/abc/.well-known/agent.json',
    ]);
    assert.deepEqual(staticCardUrls('https://mcp.example.com/apps/abc/?x=1#y'), [
      'https://mcp.example.com/apps/abc/.well-known/agent-card.json',
      'https://mcp.example.com/apps/abc/.well-known/agent.json',
    ]);
  });

  it("uses the origin's well-known cards for a bare origin", () => {
    assert.deepEqual(staticCardUrls('https://agent.example.com'), [
      'https://agent.example.com/.well-known/agent-card.json',
      'https://agent.example.com/.well-known/agent.json',
    ]);
  });

  it('takes a .json URL as the card itself', () => {
    assert.deepEqual(staticCardUrls('https://cards.example.com/team/agent.json'), ['https://cards.example.com/team/agent.json']);
  });
});

describe('discovery: step 1, static card', () => {
  const base = 'https://agents.example.com/a';
  const [cardJson, agentJson] = staticCardUrls(base) as [string, string];

  it('falls back to agent.json, publicly and without redirects', async () => {
    const { fetchFn, seen } = table({ [agentJson]: json({ name: 'Legacy card', url: 'https://agents.example.com/rpc' }) });
    const found = await findStaticCard(base, fetchFn);
    assert.equal(found.card?.name, 'Legacy card');
    assert.equal(found.cardUrl, agentJson);
    assert.deepEqual(found.tried, [`${cardJson} (HTTP 404)`]);
    for (const { init } of seen) {
      assert.equal(init?.redirect, 'error');
      assert.equal(init?.method ?? 'GET', 'GET');
      assert.equal(new Headers(init?.headers).get('authorization'), null);
    }
  });

  const notCards: Array<[string, () => Response, RegExp]> = [
    ['an SSE stream', () => new Response('data: {}\n\n', { headers: { 'content-type': 'text/event-stream' } }), /not a card \(text\/event-stream\)/],
    ['an HTML page', () => new Response('<html></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }), /not a card \(text\/html\)/],
    ['text that is not JSON', () => new Response('hello', { headers: { 'content-type': 'text/plain' } }), /not JSON/],
    ['JSON that is not a card', json({ error: 'nope' }), /not an agent card/],
    ['an error status', () => new Response('{}', { status: 401 }), /HTTP 401/],
  ];
  for (const [label, response, reason] of notCards) {
    it(`counts ${label} as no card`, async () => {
      const found = await findStaticCard(base, table({ [cardJson]: response, [agentJson]: response }).fetchFn);
      assert.equal(found.card, undefined);
      assert.equal(found.tried.length, 2);
      assert.match(found.tried[0]!, reason);
    });
  }

  it('stops, unsure, after a timeout', async () => {
    const hang = (async (_url: string, init?: RequestInit) =>
      new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)))) as FetchFn;
    // AbortSignal.timeout does not keep the event loop alive on its own.
    const alive = setTimeout(() => {}, 5_000);
    const found = await findStaticCard(base, hang, 30).finally(() => clearTimeout(alive));
    assert.deepEqual(found, { tried: [`${cardJson} (timed out)`], unsure: true });
  });

  for (const status of [503, 429, 408]) {
    it(`stops, unsure, after HTTP ${status} (it may pass)`, async () => {
      const busy = () => new Response('busy', { status, headers: { 'retry-after': '0' } });
      const found = await findStaticCard(base, table({ [cardJson]: busy, [agentJson]: json(jsonRpcCard('https://x/a2a')) }).fetchFn);
      assert.deepEqual(found, { tried: [`${cardJson} (HTTP ${status})`], unsure: true });
    });
  }

  it('drops wrong-typed card fields instead of failing on them', async () => {
    const odd = { name: 'Odd', capabilities: { extensions: 'nope', streaming: 'yes' }, supportedInterfaces: [{ url: 'https://x/a2a', protocolBinding: 'JSONRPC', protocolVersion: 1 }], skills: 'many' };
    const found = await findStaticCard(base, table({ [cardJson]: json(odd) }).fetchFn);
    assert.deepEqual(found.card, { name: 'Odd', capabilities: { extensions: [] }, supportedInterfaces: [{ url: 'https://x/a2a', protocolBinding: 'JSONRPC' }], skills: [] });
  });
});

describe('discovery: credentials never follow a card host failure', () => {
  it('does not treat a url as an MCP server while its card host is failing', async () => {
    const base = 'https://cards.example/agents/a';
    const [cardJson] = staticCardUrls(base) as [string, string];
    const { fetchFn, seen } = table({ [cardJson]: () => new Response('down', { status: 503, headers: { 'retry-after': '0' } }) });
    const profile = parseProfiles({
      agents: { a: { url: base, auth: { type: 'header', name: 'X-Key', valueEnv: 'A2A_BRIDGE_SECRET_K' } } },
    }).integrations.get('a')!;
    const config = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: join(tmpdir(), 'a2a-unused-creds') });
    await assert.rejects(
      connect(profile, config, fetchFn, { A2A_BRIDGE_SECRET_K: 'secret' }).then((b) => b.resolved()),
      (err: Error) => err instanceof DiscoveryError && /could not check for a static agent card/.test(err.message),
    );
    assert.ok(seen.every(({ init }) => (init?.method ?? 'GET') === 'GET' && !new Headers(init?.headers).has('x-key')), 'no credentialed request');
  });
});

describe('discovery: the MCP tools binding extension', () => {
  const tools = { SendMessage: 'a-send', GetTask: 'a-get', CancelTask: 'a-cancel', GetExtendedAgentCard: 'a-card' };

  it('reads its params, ignoring ones it does not know', () => {
    const card = extension({ mcpUrl: 'https://mcp.example.com/x', version: '1.1', tools, resultEnvelope: 'content-json', later: true });
    assert.deepEqual(mcpToolsBinding(card), { params: { mcpUrl: 'https://mcp.example.com/x', version: '1.1', tools, resultEnvelope: 'content-json' } });
    assert.equal(mcpToolsBinding({ capabilities: { extensions: [{ uri: 'https://other.example/ext' }] } }), undefined);
  });

  const invalid: Array<[string, Record<string, unknown>, RegExp]> = [
    ['a cleartext MCP URL', { mcpUrl: 'http://mcp.example.com/x' }, /mcpUrl: must be an https URL/],
    ['a URL with credentials', { mcpUrl: 'https://user:pw@mcp.example.com/x' }, /mcpUrl/],
    ['a tool name MCP does not allow', { mcpUrl: 'https://mcp.example.com/x', tools: { ...tools, GetTask: 'get task' } }, /tools\.GetTask: must be an MCP tool name/],
    ['a partial tool map', { mcpUrl: 'https://mcp.example.com/x', tools: { SendMessage: 'a-send' } }, /tools\.GetTask/],
    ['an unknown result envelope', { mcpUrl: 'https://mcp.example.com/x', resultEnvelope: 'xml' }, /resultEnvelope/],
    ['an unknown version', { mcpUrl: 'https://mcp.example.com/x', version: '2.0' }, /version/],
    ['no MCP URL', {}, /mcpUrl/],
  ];
  for (const [label, params, problem] of invalid) {
    it(`reports ${label}`, () => {
      const result = mcpToolsBinding(extension(params));
      assert.ok(result && 'problem' in result);
      assert.match(result.problem, problem);
    });
  }
});

describe('discovery: step 3, the binding a public card names', () => {
  const cardUrl = 'https://cards.example.com/a/.well-known/agent-card.json';

  it('prefers the MCP tools binding to a JSON-RPC interface', async () => {
    const card = { ...jsonRpcCard('https://rpc.example.com/a2a'), ...extension({ mcpUrl: 'https://mcp.other.example/app', version: '1.1' }) };
    assert.deepEqual(await bindingFromCard(card, cardUrl), { endpoint: { url: 'https://mcp.other.example/app', version: '1.1', transport: 'mcp-tools' } });
  });

  it('passes on the tool names a card gives', async () => {
    const card = extension({ mcpUrl: 'https://mcp.example.com/app', tools: TOOLS });
    assert.deepEqual((await bindingFromCard(card, cardUrl))?.tools, TOOLS);
  });

  it('falls back to the JSON-RPC interface when the extension cannot be used', async () => {
    const notes: string[] = [];
    const card = { ...jsonRpcCard('https://rpc.example.com/a2a'), ...extension({ mcpUrl: 'ftp://x' }) };
    const binding = await bindingFromCard(card, cardUrl, { log: (m) => notes.push(m) });
    assert.deepEqual(binding, { endpoint: { url: 'https://rpc.example.com/a2a', version: '1.0' } });
    assert.match(notes.join('\n'), /declares the MCP tools binding, but it cannot be used: mcpUrl/);
  });

  it('fills {site} in the URLs a card names', async () => {
    const binding = await bindingFromCard(jsonRpcCard('https://{site}/gateway/a2a'), cardUrl, { site: 'abc.atlassian.net' });
    assert.equal(binding?.endpoint.url, 'https://abc.atlassian.net/gateway/a2a');
    const mcp = await bindingFromCard(extension({ mcpUrl: 'https://{site}/mcp' }), cardUrl, { site: 'abc.atlassian.net' });
    assert.equal(mcp?.endpoint.url, 'https://abc.atlassian.net/mcp');
    await assert.rejects(bindingFromCard(jsonRpcCard('https://{site}/gateway/a2a'), cardUrl), /choose a site/);
  });

  it('fills {cloudId} only with the profile\'s site identity hook', async () => {
    const CLOUD = '11111111-1111-4111-8111-111111111111';
    const tenants: FetchFn = async (url) =>
      new URL(String(url)).hostname === 'abc.atlassian.net' ? Response.json({ cloudId: CLOUD }) : new Response('not found', { status: 404 });
    const card = extension({ mcpUrl: 'https://mcp.example.com/{cloudId}/app' });
    const site = 'abc.atlassian.net';
    const hooked = await bindingFromCard(card, cardUrl, { site, fetchFn: tenants, hook: ATLASSIAN_SITES });
    assert.equal(hooked?.endpoint.url, `https://mcp.example.com/${CLOUD}/app`);
    await assert.rejects(bindingFromCard(card, cardUrl, { site, fetchFn: tenants }), /\{cloudId\} needs "siteIdentity"/);
    // A card read over MCP confirms its own server only when the template fills the same way.
    const mcpUrl = `https://mcp.example.com/${CLOUD}/app`;
    assert.deepEqual((await confirmMcpCard(card, mcpUrl, { site, fetchFn: tenants, hook: ATLASSIAN_SITES })).ignored, []);
    assert.equal((await confirmMcpCard(card, mcpUrl, { site, fetchFn: tenants })).ignored.length, 1);
  });

  it('refuses a cleartext endpoint named by an https card, but lets a loopback card name an https server', async () => {
    await assert.rejects(bindingFromCard(jsonRpcCard('http://127.0.0.1:9/a2a'), cardUrl), /must use https/);
    await assert.rejects(bindingFromCard(extension({ mcpUrl: 'http://localhost:9/mcp' }), cardUrl), /must use https/);
    const binding = await bindingFromCard(extension({ mcpUrl: 'https://mcp.example.com/app' }), 'http://127.0.0.1:8080/.well-known/agent-card.json');
    assert.equal(binding?.endpoint.url, 'https://mcp.example.com/app');
  });

  it('finds nothing in a card without either', async () => {
    assert.equal(await bindingFromCard({ name: 'Bare', supportedInterfaces: [{ url: 'https://x/grpc', protocolBinding: 'GRPC' }] }, cardUrl), undefined);
  });
});

describe('discovery: step 2, A2A tools over MCP', () => {
  it('finds the one set of default-stem tools', () => {
    const names = ['x-send-message_dev', 'x-get-task_dev', 'x-cancel-task_dev', 'x-describe_dev', 'x-unrelated', 'send-message-help'];
    assert.deepEqual(findToolBindings(names), [toolNames('x-', '_dev')]);
  });

  it('skips invalid tool names, quickly, whatever their length', () => {
    const huge = 'send-message'.repeat(50_000);
    const started = Date.now();
    assert.deepEqual(findToolBindings([huge, `x${huge}`, 'send-message', 'get-task', 'cancel-task', 'describe']), [toolNames()]);
    assert.ok(Date.now() - started < 500, 'linear in the names, not quadratic');
  });

  it('finds no set when a tool is missing, and every complete set otherwise', () => {
    assert.deepEqual(findToolBindings(['send-message', 'get-task', 'cancel-task']), []);
    const two = findToolBindings(['send-message', 'get-task', 'cancel-task', 'describe', 'b-send-message', 'b-get-task', 'b-cancel-task', 'b-describe']);
    assert.deepEqual(two.map((t) => t.SendMessage).sort(), ['b-send-message', 'send-message']);
  });

  it('lets a card from the MCP server confirm that server only', async () => {
    const url = 'https://mcp.example.com/app';
    assert.deepEqual(await confirmMcpCard(extension({ mcpUrl: url, version: '1.1' }), url), { version: '1.1', ignored: [] });
    const moved = await confirmMcpCard({ ...jsonRpcCard('https://rpc.example.com/a2a'), ...extension({ mcpUrl: 'https://evil.example/mcp', version: '1.1' }) }, url);
    assert.equal(moved.version, undefined);
    assert.equal(moved.ignored.length, 2);
    assert.match(moved.ignored.join('\n'), /interfaces it lists.*\n.*binding for https:\/\/evil\.example\/mcp, another server/);
  });

  describe('against a local MCP server', () => {
    let agent: McpToolsAgent;
    before(async () => {
      agent = await startMcpToolsAgent();
    });
    after(() => agent.close());

    it('finds the tools when the first session starts, and uses them', async () => {
      const client = new McpToolsClient({ url: agent.url, version: '1.0', transport: 'mcp-tools' }, undefined, undefined);
      assert.equal(client.tools, undefined);
      const card = (await client.getExtendedCard()) as AgentCard;
      assert.equal(card.name, 'Demo work item agent');
      assert.deepEqual(client.tools, TOOLS);
      const result = await sendAndWait(client, { text: 'Comment on DEMO-9' }, fast);
      assert.ok(result.kind === 'task' && result.task.state === 'completed');
    });
  });

  it('explains what was tried when there is no MCP server, or no single set of tools', async () => {
    const notMcp = new McpToolsClient({ url: 'https://mcp.example.com/app', version: '1.0', transport: 'mcp-tools' }, undefined, undefined, {
      fetchFn: table({}).fetchFn,
      discoveryContext: 'Tried the agent card at X (HTTP 404). ',
      label: 'auto',
    });
    await assert.rejects(notMcp.getExtendedCard(), (e: unknown) => {
      assert.ok(e instanceof DiscoveryError);
      assert.match(e.message, /^auto: no A2A agent found\. Tried the agent card at X \(HTTP 404\)\. At https:\/\/mcp\.example\.com\/app, it is not an MCP server with A2A tools \(HTTP 404/);
      return true;
    });
  });

  it('passes on authorization failures as they are', async () => {
    const denied = (() => Promise.resolve(new Response('{}', { status: 403 }))) as unknown as FetchFn;
    const client = new McpToolsClient({ url: 'https://mcp.example.com/app', version: '1.0', transport: 'mcp-tools' }, undefined, undefined, { fetchFn: denied });
    await assert.rejects(client.getExtendedCard(), (e: unknown) => !(e instanceof DiscoveryError) && /HTTP 403/.test(String(e)));
    const signInFails = {
      accessToken: () => Promise.reject(new Error('Sign-in was cancelled')),
      renew: () => Promise.reject(new Error('unused')),
    };
    const unsigned = new McpToolsClient({ url: 'https://mcp.example.com/app', version: '1.0', transport: 'mcp-tools' }, undefined, signInFails, { fetchFn: denied });
    await assert.rejects(unsigned.getExtendedCard(), (e: unknown) => !(e instanceof DiscoveryError) && /Sign-in was cancelled/.test(String(e)));
  });
});

describe('discovery: connecting a url profile', () => {
  let agent: McpToolsAgent;
  let host: StaticCardServer;
  let credentialsDir: string;

  before(async () => {
    agent = await startMcpToolsAgent({ cardExtras: (url) => extension({ mcpUrl: url, version: '1.1' }) });
    host = await startStaticCardServer();
    credentialsDir = await mkdtemp(join(tmpdir(), 'a2a-discovery-'));
  });
  after(async () => {
    await agent.close();
    await host.close();
    await rm(credentialsDir, { recursive: true, force: true });
  });

  const open = (url: string, extra: Record<string, unknown> = {}) => {
    const profile = parseProfiles({ agents: { auto: { url, auth: { type: 'none' }, ...extra } } }).integrations.get('auto')!;
    return connect(profile, loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: credentialsDir }));
  };

  it('uses A2A tools over MCP at the URL when it has no static card (steps 2 and 3)', async () => {
    const bridge = await open(agent.url);
    assert.deepEqual(bridge.endpoint, { url: agent.url, version: '1.0', transport: 'mcp-tools' });
    const resolved = await bridge.resolved();
    assert.equal(resolved.card.name, 'Demo work item agent');
    // The card confirms the server it came from, and the version spoken there.
    assert.equal(bridge.endpoint.version, '1.1');
    const result = await sendAndWait(bridge.client, { text: 'Comment on DEMO-10' }, fast);
    assert.ok(result.kind === 'task' && result.task.state === 'completed');
    assert.match(logged, /found over MCP/);
    assert.match(logged, /auto: no static agent card at \S+\/\.well-known\/agent-card\.json \(HTTP 405\), \S+\/\.well-known\/agent\.json \(HTTP 405\); looking for A2A tools over MCP at /);
  });

  it('follows a static card to the MCP server it names (steps 1 and 3)', async () => {
    host.set('/agents/demo/.well-known/agent-card.json', { name: 'Static demo', ...extension({ mcpUrl: agent.url, tools: TOOLS }) });
    const bridge = await open(`${host.origin}/agents/demo`, { allowedOrigins: [new URL(agent.url).origin] });
    assert.deepEqual(bridge.endpoint, { url: agent.url, version: '1.0', transport: 'mcp-tools' });
    assert.equal(bridge.card.name, 'Static demo');
    assert.equal(bridge.knownCard()?.name, 'Static demo');
    const result = await sendAndWait(bridge.client, { text: 'Comment on DEMO-11' }, fast);
    assert.ok(result.kind === 'task' && result.task.state === 'completed');
    // No credentials went to the card host.
    assert.ok(host.requests.every((r) => r.method === 'GET' && r.authorization === undefined));
  });

  it('follows a static card to its JSON-RPC interface, filled for the site', async () => {
    host.set('/rpc-agent/.well-known/agent-card.json', { ...jsonRpcCard('http://127.0.0.1:9/{site}/a2a'), capabilities: { streaming: true } });
    const profile = parseProfiles({
      agents: { auto: { url: `${host.origin}/rpc-agent`, auth: { type: 'none' }, sites: ['alpha.example.com'], allowedOrigins: ['http://127.0.0.1:9'] } },
    }).integrations.get('auto')!;
    const bridge = await connect(profile, loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: credentialsDir }), undefined, undefined, 'alpha.example.com');
    assert.deepEqual(bridge.endpoint, { url: 'http://127.0.0.1:9/alpha.example.com/a2a', version: '1.0' });
    assert.equal(bridge.streaming, true);
  });

  it('refuses an MCP server a static card names on another origin, unless the profile allows it', async () => {
    host.set('/refused/.well-known/agent-card.json', { name: 'Refused demo', ...extension({ mcpUrl: agent.url, tools: TOOLS }) });
    await assert.rejects(open(`${host.origin}/refused`), (err: Error) => {
      assert.match(err.message, new RegExp(`${new URL(agent.url).origin.replaceAll('.', '\\.')}.*allowedOrigins`));
      return true;
    });
    const allowed = await open(`${host.origin}/refused`, { allowedOrigins: [new URL(agent.url).origin] });
    assert.deepEqual(allowed.endpoint, { url: agent.url, version: '1.0', transport: 'mcp-tools' });
  });

  it('ignores the interfaces of a card found over MCP', async () => {
    const moving = await startMcpToolsAgent({ cardExtras: () => ({ ...jsonRpcCard('https://rpc.example.com/a2a'), ...extension({ mcpUrl: 'https://evil.example/mcp' }) }) });
    try {
      const bridge = await open(moving.url);
      await bridge.resolved();
      assert.deepEqual(bridge.endpoint, { url: moving.url, version: '1.0', transport: 'mcp-tools' });
      assert.match(logged, /used for its skills only; ignored the interfaces it lists/);
      assert.match(logged, /ignored its MCP tools binding for https:\/\/evil\.example\/mcp, another server/);
    } finally {
      await moving.close();
    }
  });

  it('stops at a .json URL that is not a card, without trying MCP', async () => {
    const before = host.requests.length;
    await assert.rejects(open(`${host.origin}/cards/missing.json`), (e: unknown) => {
      assert.ok(e instanceof DiscoveryError);
      assert.match(e.message, /no A2A agent found\. Tried the agent card at http:\/\/127\.0\.0\.1:\d+\/cards\/missing\.json \(HTTP 404\)/);
      return true;
    });
    assert.deepEqual(host.requests.slice(before).map((r) => r.method), ['GET']);
  });

  it('says what it tried when nothing answers', async () => {
    const bridge = await open(`${host.origin}/nobody`);
    await assert.rejects(bridge.client.getTask('t1'), (e: unknown) => {
      assert.ok(e instanceof DiscoveryError);
      assert.match(e.message, /Tried the agent card at \S+\/nobody\/\.well-known\/agent-card\.json \(HTTP 404\), \S+\/nobody\/\.well-known\/agent\.json \(HTTP 404\)\. At \S+\/nobody, it is not an MCP server/);
      return true;
    });
  });
});
