/**
 * MCP Apps views in plain mode (prototype): views forwarded only for agents with relay.apps and clients
 * that render them; one site serves the view as it is with view-only tools under the server's names,
 * several sites put the routing script in front; the script itself, run against a stand-in window.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { after, before, describe, it, mock } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { APP_MIME_TYPE, APPS_EXTENSION, appsSetting, viewsHeldBack, bridgedView, clientRendersApps, forwardsApps, isTerminalClient, userDecidesApps, parseViewUri, toolUi, viewScript, viewUri, withViewScript } from '../src/apps.ts';
import { loadConfig } from '../src/config.ts';
import { aliasable, BRIDGE_TOOL_NAMES, planTools } from '../src/plain.ts';
import { parseProfiles } from '../src/profiles.ts';
import { createServer } from '../src/server.ts';
import { startRelayServer, type RelayServer } from './fixtures/relay-mcp-server.ts';

let logged = '';
before(() => {
  mock.method(console, 'error', (...args: unknown[]) => void (logged += `${args.join(' ')}\n`));
});

const RENDERS = { extensions: { [APPS_EXTENSION]: { mimeTypes: [APP_MIME_TYPE] } } };

/** The README's list to start from, as an admin would copy it into the profile file. */
const TERMINALS = ['claude-code', 'codex', 'gemini-cli', 'qwen-code', 'opencode', 'crush', 'aider', 'cursor-agent'];

describe('MCP Apps: the parts', () => {
  it('knows a client renders views only when it declares the extension with the MCP Apps type', () => {
    assert.equal(clientRendersApps(RENDERS as never), true);
    assert.equal(clientRendersApps({ extensions: { [APPS_EXTENSION]: { mimeTypes: ['text/html'] } } } as never), false);
    assert.equal(clientRendersApps({}), false);
    assert.equal(clientRendersApps(undefined), false);
  });

  it('with "always", lets clients that say nothing render views, but not terminal clients', () => {
    assert.equal(clientRendersApps({}, 'MCP Apps Host', true), true);
    assert.equal(clientRendersApps(undefined, 'some-host', true), true);
    assert.equal(clientRendersApps({}, 'MCP Apps Host'), false, 'not without "always"');
    for (const name of ['claude-code', 'codex-mcp-client', 'gemini-cli-mcp-client', 'opencode', 'Qwen-Code']) assert.equal(clientRendersApps({}, name, true, TERMINALS), false, name);
    assert.equal(clientRendersApps({}, undefined, true), false, 'a client without a name');
    // A client that declares extensions has said what it renders, "always" or not.
    assert.equal(clientRendersApps({ extensions: {} } as never, 'some-host', true), false);
    assert.equal(clientRendersApps({ extensions: { [APPS_EXTENSION]: { mimeTypes: ['text/html'] } } } as never, 'some-host', true), false);
    assert.equal(clientRendersApps(RENDERS as never, 'claude-code', true, TERMINALS), true, 'a declaration wins over the name');
  });

  it('takes the terminal clients only from the profile file', () => {
    assert.equal(isTerminalClient('Claude-Code', TERMINALS), true, 'case ignored');
    assert.equal(isTerminalClient('new-agent-cli', ['New-Agent']), true, 'part of the name');
    assert.equal(isTerminalClient('claude-code', ['new-agent']), false, 'only what the list names');
    assert.equal(isTerminalClient('claude-code'), false, 'no list, no terminal clients: the bridge keeps none of its own');
    assert.equal(clientRendersApps({}, 'new-agent-cli', true, ['new-agent']), false);
    assert.equal(clientRendersApps({}, 'claude-code', true), true, 'without a list, "always" reaches every client that says nothing');
    const file = (terminalClients?: unknown) => ({ agents: { a: { mcpTools: { url: 'https://example.com/mcp' }, mcpMode: 'plain', auth: { type: 'none' } } }, ...(terminalClients ? { terminalClients } : {}) });
    assert.deepEqual(parseProfiles(file([' new-agent '])).terminalClients, ['new-agent']);
    assert.equal(parseProfiles(file()).terminalClients, undefined);
    assert.throws(() => parseProfiles(file([''])));
    assert.throws(() => parseProfiles(file('claude-code')));
  });

  it('accepts relay.apps "always", "if-declared" and "never", nothing else', () => {
    const profile = (apps: unknown) => ({ agents: { a: { mcpTools: { url: 'https://example.com/mcp' }, mcpMode: 'plain', auth: { type: 'none' }, relay: { apps } } } });
    assert.equal(parseProfiles(profile('always')).integrations.get('a')?.relay?.apps, 'always');
    assert.equal(parseProfiles(profile('if-declared')).integrations.get('a')?.relay?.apps, 'if-declared');
    assert.equal(parseProfiles(profile('never')).integrations.get('a')?.relay?.apps, 'never');
    for (const wrong of [true, false, 'sometimes']) assert.throws(() => parseProfiles(profile(wrong)), String(wrong));
  });

  it('forwards views where declared unless the profile or the user says otherwise', () => {
    const plain = (relay?: unknown) => parseProfiles({ agents: { a: { mcpTools: { url: 'https://example.com/mcp' }, mcpMode: 'plain', auth: { type: 'none' }, ...(relay ? { relay } : {}) } } }).integrations.get('a')!;
    assert.equal(forwardsApps(plain()), true);
    assert.equal(forwardsApps(plain({ apps: 'never' })), false);
    assert.equal(appsSetting(plain()), 'if-declared');
    assert.equal(appsSetting(plain(), 'always'), 'always', 'the user agreed');
    assert.equal(appsSetting(plain({ apps: 'if-declared' }), 'always'), 'always', '"if-declared" leaves it to the user too');
    assert.equal(appsSetting(plain({ apps: 'always' }), 'if-declared'), 'always', '"always" is final');
    assert.equal(userDecidesApps(plain()), true);
    assert.equal(userDecidesApps(plain({ apps: 'if-declared' })), true);
    assert.equal(userDecidesApps(plain({ apps: 'always' })), false);
    assert.equal(userDecidesApps(plain({ apps: 'never' })), false);
  });

  it('reads a tool’s view link and visibility, including the older key', () => {
    const tool = (meta: unknown): Tool => ({ name: 't', inputSchema: { type: 'object' }, _meta: meta as Tool['_meta'] });
    assert.deepEqual(toolUi(tool({ ui: { resourceUri: 'ui://a/b.html', visibility: ['app', 'x', 'app'] } })), { resourceUri: 'ui://a/b.html', visibility: ['app'] });
    assert.deepEqual(toolUi(tool({ 'ui/resourceUri': 'ui://a/old.html' })), { resourceUri: 'ui://a/old.html' });
    assert.equal(toolUi(tool({ ui: { resourceUri: 'https://evil.example.com/' } })), undefined);
    assert.equal(toolUi(tool({ ui: { resourceUri: 'ui://a/"><script>' } })), undefined);
    assert.equal(toolUi(tool(undefined)), undefined);
  });

  it('names views ui://a2a-bridge/<agent>/<the server’s URI>', () => {
    assert.equal(viewUri('mon', 'ui://grafana/app.html'), 'ui://a2a-bridge/mon/ui://grafana/app.html');
    assert.deepEqual(parseViewUri('ui://a2a-bridge/mon/ui://grafana/app.html'), { agent: 'mon', upstream: 'ui://grafana/app.html' });
    for (const uri of ['ui://grafana/app.html', 'ui://a2a-bridge/mon', 'ui://a2a-bridge//ui://x', 'ui://a2a-bridge/mon/https://x']) assert.equal(parseViewUri(uri), undefined, uri);
  });

  it('leaves view-only tools out unless views are forwarded', () => {
    const profile = parseProfiles({ agents: { mon: { url: 'https://mon.example.com/mcp', mcpMode: 'plain', auth: { type: 'none' }, } } }).integrations.get('mon')!;
    const tools: Tool[] = [
      { name: 'shown', inputSchema: { type: 'object' } },
      { name: 'view-only', inputSchema: { type: 'object' }, _meta: { ui: { visibility: ['app'] } } },
    ];
    const without = planTools(profile, [{ tools }]);
    assert.deepEqual(without.tools.map((t) => t.upstream), ['shown']);
    assert.match(without.notes.join('\n'), /view-only is not forwarded: it is for MCP Apps views only, which the client does not render/);
    assert.deepEqual(planTools(profile, [{ tools }], 256, true).tools.map((t) => t.upstream), ['shown', 'view-only']);
  });

  it('never lists a server’s tool for its views under the bridge’s names or another agent’s', () => {
    assert.ok(aliasable('chart-data'));
    for (const name of ['add_site', 'remove_site', 'ask_agent', 'list_agents', 'other__query', 'other__connect', 'x'.repeat(65), 'a b']) assert.ok(!aliasable(name), name);
  });

  it('holds views back where they could reach another agent’s resources or a site added on another origin', () => {
    const agents = (extra: Record<string, unknown> = {}) =>
      parseProfiles({
        agents: {
          mon: { mcpTools: { url: 'https://mcp.example.com/mcp' }, mcpMode: 'plain', auth: { type: 'none' }, sites: { eu: { url: 'https://mcp.example.com/eu' }, us: { url: 'https://us.example.com/mcp' } } },
          ...extra,
        },
      }).integrations;
    const all = agents();
    assert.equal(viewsHeldBack(all.get('mon')!, all.values()), undefined, 'sites from the profile');
    const sharing = agents({ docs: { mcpTools: { url: 'https://docs.example.com/mcp' }, mcpMode: 'plain', auth: { type: 'none' }, relay: { resources: true } } });
    assert.match(viewsHeldBack(sharing.get('mon')!, sharing.values()) ?? '', /resources of integration docs/);
    assert.equal(viewsHeldBack(sharing.get('docs')!, sharing.values()), undefined, 'its own resources');
    const mon = all.get('mon')!;
    mon.namedSites!.set('mine', { label: 'mine', url: 'https://mcp.example.com/mine', aliases: [], tags: [], userAdded: true });
    assert.equal(viewsHeldBack(mon, all.values()), undefined, 'added on an origin the profile names');
    mon.namedSites!.set('elsewhere', { label: 'elsewhere', url: 'https://other.example.org/mcp', aliases: [], tags: [], userAdded: true });
    assert.match(viewsHeldBack(mon, all.values()) ?? '', /site elsewhere was added on an origin the profile doesn't name/);
    const always = { ...mon, relay: { apps: 'always' as const } };
    assert.equal(viewsHeldBack(always, sharing.values()), undefined, 'the profile accepts it');
  });

  it('puts the script before the view’s own scripts', () => {
    assert.equal(withViewScript('<html><head><script>a</script></head></html>', 'S'), '<html><head><script>S</script><script>a</script></head></html>');
    assert.equal(withViewScript('<!DOCTYPE html><HTML lang="en"><body></body></HTML>', 'S'), '<!DOCTYPE html><HTML lang="en"><script>S</script><body></body></HTML>');
    assert.equal(withViewScript('<!doctype html><p>x', 'S'), '<!doctype html><script>S</script><p>x');
    assert.equal(withViewScript('<p>x', 'S'), '<script>S</script><p>x');
  });

  it('serves a view as one MCP Apps document with the server’s CSP, not its domain', () => {
    const result = {
      contents: [
        { uri: 'ui://g/a.html', mimeType: 'text/html;profile=mcp-app', blob: Buffer.from('<html><head></head></html>').toString('base64'), _meta: { ui: { csp: { connectDomains: ['https://a.example.com'] }, domain: 'g.example.com', permissions: {}, other: 1 } } },
      ],
    };
    assert.deepEqual(bridgedView('mon', 'ui://g/a.html', result), {
      contents: [{ uri: 'ui://a2a-bridge/mon/ui://g/a.html', mimeType: APP_MIME_TYPE, text: '<html><head></head></html>', _meta: { ui: { csp: { connectDomains: ['https://a.example.com'] }, permissions: {} } } }],
    });
    assert.match((bridgedView('mon', 'ui://g/a.html', result, 'S').contents[0] as { text: string }).text, /<head><script>S<\/script><\/head>/);
    assert.throws(() => bridgedView('mon', 'ui://g/a.js', { contents: [{ uri: 'ui://g/a.js', mimeType: 'text/javascript', text: 'x' }] }), /is not of type text\/html;profile=mcp-app/);
  });

  it('keeps names in the script from ending the script element', () => {
    assert.doesNotMatch(viewScript('mon', 'a</script><b'), /<\/script>/);
  });
});

/** The script, run against a stand-in window: a parent that records what the view sends, and message events. */
function runScript(agent: string, prefix: string) {
  const sent: unknown[] = [];
  const listeners: Array<(e: unknown) => void> = [];
  const parent = { postMessage: (message: unknown) => void sent.push(message) };
  class MessageEvent {
    readonly #source: unknown;
    readonly data: unknown;
    constructor(data: unknown, source: unknown) {
      this.data = data;
      this.#source = source;
    }
    get source(): unknown {
      return this.#source;
    }
  }
  const window: Record<string, unknown> = { parent, addEventListener: (_: string, fn: (e: unknown) => void) => void listeners.push(fn) };
  runInNewContext(viewScript(agent, prefix), { window, MessageEvent, Proxy, Reflect, Object });
  const receive = (data: unknown) => {
    const event = new MessageEvent(data, parent);
    for (const fn of listeners) fn(event);
    return event;
  };
  // Messages are built in the script's realm: compared as JSON.
  return { sent: { get json() { return JSON.parse(JSON.stringify(sent)) as unknown[]; } }, window, receive };
}

describe('MCP Apps: the script in front of a multi-site view', () => {
  it('renames tool calls, adds the site from the tool input, and keeps the view’s source check working', () => {
    const { sent, window, receive } = runScript('mon', 'grafana');
    const stand = window['parent'] as { postMessage(m: unknown, o: string): void };
    // The view saved window.parent and compares each message's source to it.
    const event = receive({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: { bridge_site: 'prod-eu', x: 1 } } }) as { source: unknown };
    assert.equal(event.source, stand);
    stand.postMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_panel_image', arguments: { uid: 'a' } } }, '*');
    stand.postMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'grafana__search', arguments: {} } }, '*');
    stand.postMessage({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'ui://grafana/viz.js' } }, '*');
    stand.postMessage({ jsonrpc: '2.0', id: 4, method: 'ui/open-link', params: { url: 'https://x' } }, '*');
    assert.deepEqual(sent.json, [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'grafana__get_panel_image', arguments: { uid: 'a', bridge_site: 'prod-eu' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'grafana__search', arguments: {} } },
      { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'a2a-bridge://mon/prod-eu/ui://grafana/viz.js' } },
      { jsonrpc: '2.0', id: 4, method: 'ui/open-link', params: { url: 'https://x' } },
    ]);
  });

  it('takes the site from the tool result when the input named none', () => {
    const { sent, window, receive } = runScript('mon', 'mon');
    const stand = window['parent'] as { postMessage(m: unknown, o: string): void };
    stand.postMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'a' } }, '*');
    receive({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { content: [], _meta: { 'a2a-bridge/site': 'us' } } });
    stand.postMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'a' } }, '*');
    assert.deepEqual(sent.json, [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mon__a', arguments: {} } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mon__a', arguments: { bridge_site: 'us' } } },
    ]);
  });
});

describe('MCP Apps: end to end', () => {
  let server: RelayServer;
  let dir: string;
  let client: Client;

  before(async () => {
    server = await startRelayServer();
    dir = await mkdtemp(join(tmpdir(), 'a2a-apps-'));
  });
  after(async () => {
    await client?.close();
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  });

  /** The questions about views the client was asked, and how it answers them. */
  let viewQuestions: string[] = [];
  let viewsAnswer: 'accept' | 'decline' = 'decline';
  let credentials = '';

  async function open(
    renders: boolean,
    apps?: 'always' | 'if-declared' | 'never',
    name = 'apps-test',
    { keepAnswers = false, terminalClients = TERMINALS, sharing = false }: { keepAnswers?: boolean; terminalClients?: string[] | null; sharing?: boolean } = {},
  ): Promise<void> {
    await client?.close();
    // A fresh credentials directory, so an answer still being saved by the last session lands elsewhere.
    if (!keepAnswers) credentials = await mkdtemp(join(dir, 'credentials-'));
    viewQuestions = [];
    const config = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: credentials, A2A_BRIDGE_USER_SITES: join(dir, 'user-sites.json') });
    const relay = { ...(apps === undefined ? {} : { apps }) };
    const profiles = parseProfiles({
      agents: {
        one: { mcpTools: { url: server.url }, mcpMode: 'plain', auth: { type: 'none' }, relay },
        multi: { mcpTools: { url: server.url }, mcpMode: 'plain', auth: { type: 'none' }, relay, sites: { eu: {}, us: {} } },
        plain: { mcpTools: { url: server.url }, mcpMode: 'plain', auth: { type: 'none' }, relay: { apps: 'never' } },
        ...(sharing ? { docs: { mcpTools: { url: server.url }, mcpMode: 'plain', auth: { type: 'none' }, relay: { apps: 'never', resources: true } } } : {}),
      },
      ...(terminalClients ? { terminalClients } : {}),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name, version: '0' }, { capabilities: { elicitation: { form: {} }, ...(renders ? RENDERS : {}) } });
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      if (!request.params.message.includes('interactive views')) return { action: 'accept', content: { bridge_site: 'eu' } };
      viewQuestions.push(request.params.message);
      return { action: viewsAnswer };
    });
    await Promise.all([createServer(config, profiles, { plainStartup: false }).connect(serverTransport), client.connect(clientTransport)]);
    await client.callTool({ name: 'one__connect', arguments: {} });
    await client.callTool({ name: 'plain__connect', arguments: {} });
    for (const site of ['eu', 'us']) await client.callTool({ name: 'multi__connect', arguments: { bridge_site: site } });
  }
  const tools = async () => new Map((await client.listTools()).tools.map((t) => [t.name, t]));
  /** Waits until both agents with views have their answer saved. */
  async function saved(views: string): Promise<void> {
    for (let i = 0; i < 100; i++) {
      const all = JSON.parse(await readFile(join(credentials, '_answers.json'), 'utf8').catch(() => '{}')) as Record<string, { views?: string }>;
      if (all['one']?.views === views && all['multi']?.views === views) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail(`answers not saved as ${views}: ${await readFile(join(credentials, '_answers.json'), 'utf8').catch(() => 'no file')}; asked ${viewQuestions.length}`);
  }
  /** The answer to a question is saved before the list changes, so the test waits for the list. */
  async function until(check: (listed: Map<string, Tool>) => boolean): Promise<Map<string, Tool>> {
    for (let i = 0; ; i++) {
      const listed = await tools();
      if (check(listed) || i === 100) return listed;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  const text = (r: CallToolResult) => r.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');

  it('links one site’s views as they are, with view-only tools under the server’s names', async () => {
    await open(true);
    const listed = await tools();
    assert.deepEqual(listed.get('one__chart')?._meta, { ui: { resourceUri: 'ui://a2a-bridge/one/ui://notes/chart.html' } });
    assert.deepEqual(listed.get('one__chart-data')?._meta, { ui: { visibility: ['app'] } });
    // Views reach only the tools of agents whose views are forwarded: the rest are for the model only.
    assert.deepEqual(listed.get('plain__chart')?._meta, { ui: { visibility: ['model'] } });
    assert.deepEqual(listed.get('plain__link')?._meta, { ui: { visibility: ['model'] } });
    assert.deepEqual(listed.get('list_agents')?._meta, { ui: { visibility: ['model'] } });
    assert.equal(listed.get('one__link')?._meta, undefined);
    assert.ok(!listed.has('plain__chart-data'));
    // The view calls the server's names; those are for views only.
    assert.deepEqual(listed.get('chart')?._meta, { ui: { visibility: ['app'] } });
    assert.deepEqual(listed.get('chart-data')?._meta, { ui: { visibility: ['app'] } });
    // Every other name without an agent's prefix is one of the bridge's own, which no server's alias takes.
    for (const [name, t] of listed) {
      if (!name.includes('__') && !BRIDGE_TOOL_NAMES.has(name)) assert.deepEqual(t._meta, { ui: { visibility: ['app'] } }, name);
    }
    const fromView = (await client.callTool({ name: 'chart-data', arguments: {} })) as CallToolResult;
    assert.match(text(fromView), /data/);

    const view = await client.readResource({ uri: 'ui://a2a-bridge/one/ui://notes/chart.html' });
    assert.deepEqual(view.contents, [
      {
        uri: 'ui://a2a-bridge/one/ui://notes/chart.html',
        mimeType: APP_MIME_TYPE,
        text: '<!doctype html><html><head><title>Chart</title></head><body>chart</body></html>',
        _meta: { ui: { csp: { connectDomains: ['https://api.example.com'] }, prefersBorder: true } },
      },
    ]);
    // The view's own files reach it as they are, under the server's URI when one agent with one site can serve them.
    const script = await client.readResource({ uri: 'ui://notes/chart.js' });
    assert.deepEqual(script.contents, [{ uri: 'a2a-bridge://one/_/ui://notes/chart.js', mimeType: 'text/javascript', text: 'if (a < b) draw("<agent-answer>");' }]);
    // Views are not listed as resources.
    const resources = (await client.listResources()).resources.map((r) => r.uri);
    assert.ok(!resources.some((uri) => uri.includes('ui://')), resources.join(', '));
  });

  it('puts the routing script in front of a multi-site view and marks results with their site', async () => {
    await open(true);
    const listed = await tools();
    assert.deepEqual(listed.get('multi__chart')?._meta, { ui: { resourceUri: 'ui://a2a-bridge/multi/ui://notes/chart.html' } });
    assert.ok(!listed.has('multi__connect'));
    const view = await client.readResource({ uri: 'ui://a2a-bridge/multi/ui://notes/chart.html' });
    const html = (view.contents[0] as { text: string }).text;
    assert.match(html, /^<!doctype html><html><head><script>\(function \(\) \{\n {2}var PREFIX = "multi__", BRIDGE = "a2a-bridge:\/\/multi\/"/);
    assert.match(html, /<\/script><title>Chart<\/title>/);
    const script = await client.readResource({ uri: 'a2a-bridge://multi/us/ui://notes/chart.js' });
    assert.deepEqual(script.contents, [{ uri: 'a2a-bridge://multi/us/ui://notes/chart.js', mimeType: 'text/javascript', text: 'if (a < b) draw("<agent-answer>");' }]);
    const result = (await client.callTool({ name: 'multi__chart', arguments: { bridge_site: 'us' } })) as CallToolResult;
    assert.deepEqual(result._meta, { 'a2a-bridge/site': 'us' });
    const other = (await client.callTool({ name: 'multi__chart-data', arguments: { bridge_site: 'eu' } })) as CallToolResult;
    assert.equal(other._meta, undefined, 'only tools with a view carry the site');
  });

  it('forwards no views to a client that does not render them', async () => {
    await open(false);
    const listed = await tools();
    assert.equal(listed.get('one__chart')?._meta, undefined);
    assert.equal(listed.get('list_agents')?._meta, undefined);
    assert.ok(!listed.has('one__chart-data') && !listed.has('chart') && !listed.has('chart-data'));
    await assert.rejects(client.readResource({ uri: 'ui://a2a-bridge/one/ui://notes/chart.html' }), /Unknown resource/);
    await assert.rejects(client.readResource({ uri: 'ui://notes/chart.js' }), /Unknown resource/);
    await assert.rejects(client.readResource({ uri: 'a2a-bridge://multi/us/ui://notes/chart.js' }), /Unknown resource/);
    const resources = (await client.listResources()).resources.map((r) => r.uri);
    assert.ok(!resources.some((uri) => uri.includes('ui://')));
  });

  it('forwards no views for an agent whose profile turns them off', async () => {
    await open(true, 'never');
    const listed = await tools();
    assert.equal(listed.get('one__chart')?._meta, undefined);
    assert.ok(!listed.has('chart'));
    await assert.rejects(client.readResource({ uri: 'ui://a2a-bridge/one/ui://notes/chart.html' }), /Unknown resource|Method not found/);
  });

  it('holds views back while another agent forwards resources, unless the profile says "always"', async () => {
    await open(true, undefined, 'apps-test', { sharing: true });
    const listed = await tools();
    assert.equal(listed.get('one__chart')?._meta, undefined);
    assert.ok(!listed.has('chart'));
    assert.match(logged, /one: its views \(MCP Apps\) are not forwarded: its views could read the resources of integration docs, which forwards them\. "relay": \{ "apps": "always" \}/);
    await open(true, 'always', 'apps-test', { sharing: true });
    assert.deepEqual((await tools()).get('one__chart')?._meta, { ui: { resourceUri: 'ui://a2a-bridge/one/ui://notes/chart.html' } });
  });

  for (const apps of [undefined, 'if-declared' as const]) {
  it(`after signing in, asks once whether to show views in a client that did not declare them, and keeps the answer (apps ${apps ?? 'unset'})`, async () => {
    viewsAnswer = 'accept';
    await open(false, apps, 'MCP Apps Host');
    await saved('always');
    let listed = await until((l) => l.get('one__chart')?._meta !== undefined);
    assert.deepEqual(listed.get('one__chart')?._meta, { ui: { resourceUri: 'ui://a2a-bridge/one/ui://notes/chart.html' } });
    assert.ok(listed.has('chart-data'), 'view-only tools come with the views');
    assert.equal(viewQuestions.length, 2, 'one question per agent with views (one and multi), none for the agent that turns them off');
    assert.match(viewQuestions[0]!, /^The MCP server of (one|multi) shows the results of 1 tool in interactive views \(MCP Apps\):\n- chart: /);
    assert.ok(viewQuestions.every((q) => !q.includes("${")), "no unfilled placeholder in the question");
    assert.match(viewQuestions[0]!, /MCP Apps Host did not say whether it can show such views\. Show them for (one|multi) from now on/);
    assert.match(viewQuestions[0]!, /relay\.apps/);
    // The answer is kept: the next session neither asks nor needs to.
    await open(false, apps, 'MCP Apps Host', { keepAnswers: true });
    listed = await tools();
    assert.ok(listed.get('one__chart')?._meta);
    assert.deepEqual(viewQuestions, []);
  });
  }

  it('keeps views to clients that declare them when the user declines', async () => {
    viewsAnswer = 'decline';
    await open(false, undefined, 'MCP Apps Host');
    await saved('if-declared');
    assert.equal((await tools()).get('one__chart')?._meta, undefined);
    await open(false, undefined, 'MCP Apps Host', { keepAnswers: true });
    assert.deepEqual(viewQuestions, [], 'not asked again');
    // A client that declares views still gets them.
    await open(true, undefined, 'MCP Apps Host', { keepAnswers: true });
    assert.ok((await tools()).get('one__chart')?._meta);
  });

  it('asks nothing where the answer would change nothing, or the profile decided', async () => {
    viewsAnswer = 'accept';
    const cases: Array<[string, boolean, 'always' | 'never' | undefined, string, string[]?]> = [
      ['the client declares views: it gets them anyway', true, undefined, 'apps-test'],
      ['a terminal client never gets them', false, undefined, 'claude-code'],
      ['a terminal client the profile file names', false, undefined, 'MCP Apps Host', [...TERMINALS, 'apps host']],
      ['"always" in the profile', false, 'always', 'MCP Apps Host'],
      ['"never" in the profile', false, 'never', 'MCP Apps Host'],
    ];
    for (const [why, renders, apps, name, terminalClients] of cases) {
      await open(renders, apps, name, terminalClients ? { terminalClients } : {});
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(viewQuestions, [], why);
      assert.equal((await tools()).get('one__chart')?._meta !== undefined, renders || (apps === 'always' && !terminalClients), why);
    }
  });

  it('without terminalClients in the profile file, treats a terminal client like any other', async () => {
    viewsAnswer = 'decline';
    await open(false, undefined, 'claude-code', { terminalClients: null });
    await saved('if-declared');
    assert.equal(viewQuestions.length, 2, 'asked, since nothing says it runs in a terminal');
    await open(false, 'always', 'claude-code', { terminalClients: null });
    assert.ok((await tools()).get('one__chart')?._meta);
  });

  it('with "always", forwards views to a client that does not declare them, but not to a terminal client', async () => {
    await open(false, 'always', 'MCP Apps Host');
    let listed = await tools();
    assert.deepEqual(listed.get('one__chart')?._meta, { ui: { resourceUri: 'ui://a2a-bridge/one/ui://notes/chart.html' } });
    assert.deepEqual(listed.get('chart-data')?._meta, { ui: { visibility: ['app'] } });
    const view = await client.readResource({ uri: 'ui://a2a-bridge/multi/ui://notes/chart.html' });
    assert.match((view.contents[0] as { text: string }).text, /var PREFIX = "multi__"/);

    for (const [name, terminalClients] of [['claude-code', TERMINALS], ['MCP Apps Host', ['apps host']]] as const) {
      await open(false, 'always', name, { terminalClients: [...terminalClients] });
      listed = await tools();
      assert.equal(listed.get('one__chart')?._meta, undefined, name);
      assert.ok(!listed.has('chart-data'));
      await assert.rejects(client.readResource({ uri: 'ui://a2a-bridge/one/ui://notes/chart.html' }), /Unknown resource/);
    }
  });
});
