/**
 * End-to-end: a real MCP client talks to the bridge (in process), which talks
 * to a real A2A agent built on the official SDK over loopback HTTP (and, for
 * agents found from one URL, to a static card host and an MCP tools agent).
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it, mock } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema, type CallToolResult, type ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import { loadConfig, type Config } from '../src/config.ts';
import { MCP_TOOLS_EXTENSION } from '../src/discovery.ts';
import { toolNames } from '../src/mcp-tools.ts';
import { parseProfiles, type Profiles } from '../src/profiles.ts';
import { SessionStore } from '../src/sessions.ts';
import { createServer } from '../src/server.ts';
import { QUOTE_TYPE, ROUTING_EXTENSION, startTestAgent, TEST_API_KEY, type TestAgent } from './fixtures/a2a-test-agent.ts';
import { startMcpToolsAgent, TOOL_PREFIX, TOOL_SUFFIX, type McpToolsAgent } from './fixtures/mcp-tools-agent.ts';
import { startStaticCardServer, type StaticCardServer } from './fixtures/static-card-server.ts';

const SLOW_MS = 1_500;
const ASK_TIMEOUT_MS = 700;

let agent: TestAgent;
let client: Client;
let profiles: Profiles;
let config: Config;
let credentialsDir: string;
let logged = '';
const savedEnv = { ...process.env };

before(async () => {
  agent = await startTestAgent({ slowMs: SLOW_MS });
  credentialsDir = await mkdtemp(join(tmpdir(), 'a2a-integration-'));
  process.env['A2A_BRIDGE_SECRET_TEST'] = TEST_API_KEY;
  process.env['A2A_BRIDGE_SECRET_WRONG'] = 'not-the-key';
  // The bridge logs to stderr; capture it to check hints.
  mock.method(console, 'error', (...args: unknown[]) => {
    logged += `${args.join(' ')}\n`;
  });

  profiles = parseProfiles({
    default: 'spec',
    agents: {
      spec: {
        cardUrl: agent.cardUrl,
        auth: { type: 'none' },
        targets: {
          // No standard route available: text instruction, plus raw metadata.
          'my-awesome-agent': { metadata: { agentId: 'my-awesome-agent-key', agentName: 'My awesome agent' } },
          // The card declares a `billing` tenant: tenant route (by the target's name).
          billing: {},
          // The card declares the routing extension: extension route.
          memory: { extension: { uri: ROUTING_EXTENSION, data: { agentId: 'memory-agent' } } },
          // Configured tenant and extension are not declared: falls back to a custom instruction.
          helpdesk: {
            tenant: 'nope',
            extension: { uri: 'https://other.example/ext/v1', data: { a: 1 } },
            instruction: 'Helpdesk, please handle: {message}',
          },
          // Another profile, i.e. an agent with its own endpoint.
          delegate: { agent: 'keyed' },
        },
      },
      poll: { cardUrl: agent.cardUrl, streaming: false, auth: { type: 'none' } },
      v03: {
        endpoint: { url: agent.openUrl, version: '0.3' },
        streaming: true,
        auth: { type: 'none' },
        targets: { legacy: { tenant: 'billing', metadata: { agentId: 'legacy-agent' } } },
      },
      quirk: { cardUrl: agent.cardUrl, auth: { type: 'none' }, quirks: { streamDeltasWithoutAppend: true } },
      // The card, but spoken over its v0.3 interface.
      v03card: { cardUrl: agent.cardUrl, endpoint: { url: agent.openUrl, version: '0.3' }, streaming: true, auth: { type: 'none' } },
      keyed: {
        endpoint: { url: agent.keyedUrl, version: '1.0' },
        streaming: true,
        auth: { type: 'header', name: 'X-Api-Key', valueEnv: 'A2A_BRIDGE_SECRET_TEST' },
        // Raw metadata for every message to this agent.
        metadata: { agentId: 'keyed-default' },
      },
      // One agent signed in to two sites (labels only: not Atlassian, so nothing to verify).
      multi: {
        endpoint: { url: agent.openUrl, version: '1.0' },
        streaming: true,
        auth: { type: 'none' },
        sites: ['alpha.example.com', 'beta.example.com'],
      },
      // Every message goes to one target; its metadata differs per site.
      pinned: {
        endpoint: { url: agent.openUrl, version: '1.0' },
        streaming: true,
        auth: { type: 'none' },
        sites: ['north.example.com', 'south.example.com'],
        defaultTarget: 'brain',
        metadata: { agentId: 'pinned-default' },
        targets: {
          brain: {
            instruction: '@{target} Use the {target} agent: {message}',
            siteMetadata: { 'south.example.com': { agentId: 'brain-beta' } },
          },
          sidekick: {},
        },
      },
      // Its enforced default target is another agent.
      funnel: { cardUrl: agent.cardUrl, auth: { type: 'none' }, defaultTarget: 'onward', targets: { onward: { agent: 'keyed', aliases: ['/onward'] } } },
      // Per-site target metadata, without enforcement: follow-ups rebuild it for the answering site.
      sited: {
        endpoint: { url: agent.openUrl, version: '1.0' },
        streaming: true,
        auth: { type: 'none' },
        sites: ['east.example.com', 'west.example.com'],
        targets: { scout: { siteMetadata: { 'east.example.com': { agentId: 'scout-east' }, 'west.example.com': { agentId: 'scout-west' } } } },
      },
      badkey: {
        endpoint: { url: agent.keyedUrl, version: '1.0' },
        streaming: true,
        auth: { type: 'header', name: 'X-Api-Key', valueEnv: 'A2A_BRIDGE_SECRET_WRONG' },
      },
    },
  });
  config = loadConfig({
    A2A_BRIDGE_CREDENTIALS_DIR: credentialsDir,
    A2A_BRIDGE_ASK_TIMEOUT_MS: String(ASK_TIMEOUT_MS),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'integration', version: '0' });
  await Promise.all([createServer(config, profiles).connect(serverTransport), client.connect(clientTransport)]);
});

after(async () => {
  await client?.close();
  await agent?.close();
  await rm(credentialsDir, { recursive: true, force: true });
  mock.restoreAll();
  process.env = savedEnv;
});

interface Reply {
  isError: boolean;
  text: string;
  answer: string | undefined;
  meta: (key: string) => string | undefined;
}

async function call(name: string, args: Record<string, unknown>, via: Client = client): Promise<Reply> {
  const result = (await via.callTool({ name, arguments: args })) as CallToolResult;
  const blocks = result.content.map((c) => (c.type === 'text' ? c.text : ''));
  const metaBlock = blocks.length > 1 ? blocks.at(-1)! : '';
  return {
    isError: result.isError === true,
    text: blocks.join('\n'),
    answer: /<agent-answer>\n([\s\S]*?)\n<\/agent-answer>/.exec(blocks[0] ?? '')?.[1],
    meta: (key) => new RegExp(`^${key}: (.+)$`, 'm').exec(metaBlock)?.[1],
  };
}

const ask = (agentName: string, message: string, extra: Record<string, string> = {}) =>
  call('ask_agent', { agent: agentName, message, ...extra });

describe('streaming (v1.0, card discovery)', () => {
  it('joins append: true chunks', async () => {
    assert.equal((await ask('spec', 'append please')).answer, 'alpha beta gamma delta');
  });

  it('replaces the artifact with cumulative snapshots', async () => {
    assert.equal((await ask('spec', 'snapshot please')).answer, 'Hello world!');
  });

  it('follows the spec for Rovo-style deltas and logs a hint', async () => {
    const before = logged.length;
    assert.equal((await ask('spec', 'deltas please')).answer, ' five');
    assert.match(logged.slice(before), /spec: streamed chunks look like deltas/);
  });

  it('joins Rovo-style deltas when the profile sets the quirk', async () => {
    assert.equal((await ask('quirk', 'deltas please')).answer, 'one two three four five');
  });

  it('returns a direct message without a task', async () => {
    const reply = await ask('spec', 'message please');
    assert.equal(reply.answer, 'Direct message reply');
    assert.equal(reply.meta('taskId'), undefined);
  });

  it('continues an input-required task and the conversation', async () => {
    const first = await ask('spec', 'ask me something');
    assert.equal(first.meta('state'), 'input-required');
    assert.match(first.text, /Which project key should I use\?/);
    const taskId = first.meta('taskId')!;
    const contextId = first.meta('contextId')!;

    const second = await ask('spec', 'DEMO', { contextId, taskId });
    assert.equal(second.meta('state'), 'completed');
    assert.equal(second.meta('taskId'), taskId);
    assert.equal(second.answer, 'Thanks, noted: DEMO');

    const third = await ask('spec', 'plain follow-up', { contextId });
    assert.equal(third.meta('contextId'), contextId);
    assert.equal(third.answer, 'Echo: plain follow-up');
  });

  it('returns a running task on timeout and fetches it later', async () => {
    const reply = await ask('spec', 'slow please');
    assert.equal(reply.meta('state'), 'working');
    assert.match(reply.text, /still working/);
    await new Promise((r) => setTimeout(r, SLOW_MS));
    const later = await call('get_agent_task', { agent: 'spec', taskId: reply.meta('taskId') });
    assert.equal(later.meta('state'), 'completed');
    assert.equal(later.answer, 'Finally done');
  });

  it('reports a failed task', async () => {
    const reply = await ask('spec', 'fail please');
    assert.equal(reply.meta('state'), 'failed');
    assert.match(reply.text, /Simulated failure/);
  });
});

describe('polling (message/send + tasks/get)', () => {
  it('reads appended chunks stored as parts without line breaks', async () => {
    assert.equal((await ask('poll', 'append please')).answer, 'alpha beta gamma delta');
  });

  it("waits past a resumed task's stale input-required snapshot", async () => {
    const first = await ask('poll', 'ask me something');
    assert.equal(first.meta('state'), 'input-required');
    const second = await ask('poll', 'DEMO1', { contextId: first.meta('contextId')!, taskId: first.meta('taskId')! });
    assert.equal(second.meta('state'), 'completed');
    assert.equal(second.answer, 'Thanks, noted: DEMO1');
  });
});

describe('protocol v0.3', () => {
  it('streams and joins appended chunks', async () => {
    assert.equal((await ask('v03', 'append please')).answer, 'alpha beta gamma delta');
  });

  it('follows the spec for deltas without the quirk', async () => {
    assert.equal((await ask('v03', 'deltas please')).answer, ' five');
  });
});

describe('enforced default target and per-site metadata', () => {
  it('sends every message to the default target, with the metadata of the site that answers', async () => {
    const alpha = await ask('pinned', 'status?', { site: 'north.example.com' });
    assert.equal(alpha.answer, 'Echo: @brain Use the brain agent: status? [agentId=pinned-default]');
    assert.equal(alpha.meta('target'), 'brain');
    assert.equal(alpha.meta('route'), 'instruction');
    const beta = await ask('pinned', 'status?', { site: 'south.example.com' });
    assert.equal(beta.answer, 'Echo: @brain Use the brain agent: status? [agentId=brain-beta]');
  });

  it('overrides another target asked for, and says so in the note', async () => {
    const byParam = await call('ask_agent', { agent: 'pinned', target: 'sidekick', message: 'hi', site: 'south.example.com' });
    assert.equal(byParam.answer, 'Echo: @brain Use the brain agent: hi [agentId=brain-beta]');
    assert.equal(byParam.meta('target'), 'brain');
    assert.match(byParam.meta('note') ?? '', /target "sidekick" was replaced by agent pinned's enforced default target "brain"/);
    const byAlias = await call('ask_agent', { message: '/sidekick hi', site: 'north.example.com' });
    assert.equal(byAlias.meta('agent'), 'pinned');
    assert.equal(byAlias.answer, 'Echo: @brain Use the brain agent: /sidekick hi [agentId=pinned-default]');
  });

  it('keeps enforcing the default target on follow-ups', async () => {
    const first = await ask('pinned', 'first', { site: 'south.example.com' });
    const second = await ask('pinned', 'second', { contextId: first.meta('contextId')! });
    assert.equal(second.answer, 'Echo: @brain Use the brain agent: second [agentId=brain-beta]');
    assert.equal(second.meta('site'), 'https://south.example.com');
  });

  it('follows an enforced default target that is another agent', async () => {
    const reply = await ask('funnel', 'hi');
    assert.equal(reply.meta('agent'), 'keyed');
    assert.equal(reply.meta('route'), 'agent');
    assert.equal(reply.answer, 'Echo: hi [agentId=keyed-default]');
  });

  it('rebuilds per-site metadata for follow-ups instead of replaying saved metadata', async () => {
    const first = await call('ask_agent', { message: '/scout first', site: 'west.example.com' });
    assert.equal(first.answer, 'Echo: @scout first [agentId=scout-west]');
    const second = await ask('sited', 'second', { contextId: first.meta('contextId')! });
    assert.equal(second.answer, 'Echo: second [agentId=scout-west]');
    assert.equal(second.meta('target'), 'scout');
    // Saved conversations keep routing, not metadata.
    const saved = await readFile(config.sessionsFile, 'utf8');
    assert.doesNotMatch(saved, /scout-west/);
  });

  it('marks the enforced default target in the ask_agent description', async () => {
    const { tools } = await client.listTools();
    const description = tools.find((t) => t.name === 'ask_agent')?.description ?? '';
    assert.match(description, /- brain \(agent pinned; \/brain, @brain; every message to pinned goes here\)/);
  });
});

describe('agent routing (card/URL → tenant → extension → instruction, plus raw metadata)', () => {
  it('uses a tenant the card declares, discovered by target name', async () => {
    const reply = await call('ask_agent', { message: '/billing invoice status?' });
    assert.equal(reply.answer, 'Echo: invoice status? [tenant=billing]');
    assert.equal(reply.meta('target'), 'billing');
    assert.equal(reply.meta('route'), 'tenant');
  });

  it('keeps the tenant for follow-ups that only pass the contextId', async () => {
    const first = await call('ask_agent', { message: '@billing first' });
    const second = await ask('spec', 'second', { contextId: first.meta('contextId')! });
    assert.equal(second.answer, 'Echo: second [tenant=billing]');
    assert.equal(second.meta('route'), 'tenant');
    assert.equal(second.meta('target'), 'billing');
  });

  it('activates a declared extension and namespaces its data under the extension URI', async () => {
    const reply = await call('ask_agent', { target: 'memory', message: 'recall the API decision' });
    assert.equal(reply.answer, 'Echo: recall the API decision [ext.agentId=memory-agent]');
    assert.equal(reply.meta('route'), 'extension');
  });

  it('falls back to a text instruction and still sends raw metadata', async () => {
    const reply = await call('ask_agent', { message: '/my-awesome-agent what did we decide?' });
    assert.equal(reply.answer, 'Echo: @my-awesome-agent what did we decide? [agentId=my-awesome-agent-key]');
    assert.equal(reply.meta('route'), 'instruction');
  });

  it('skips undeclared tenant and extension, says why, and uses the custom instruction', async () => {
    const before = logged.length;
    const reply = await call('ask_agent', { target: 'helpdesk', message: 'printer broken' });
    assert.equal(reply.answer, 'Echo: Helpdesk, please handle: printer broken');
    assert.equal(reply.meta('route'), 'instruction');
    assert.match(logged.slice(before), /tenant "nope" is not declared/);
    assert.match(logged.slice(before), /extension https:\/\/other\.example\/ext\/v1 is not declared/);
  });

  it('routes to another agent profile, with that agent\'s own raw metadata', async () => {
    const reply = await call('ask_agent', { message: '/delegate hi' });
    assert.equal(reply.meta('agent'), 'keyed');
    assert.equal(reply.meta('route'), 'agent');
    assert.equal(reply.answer, 'Echo: hi [agentId=keyed-default]');
  });

  it('cannot use a tenant over v0.3, so it falls back to an instruction', async () => {
    const reply = await call('ask_agent', { message: '/legacy status?' });
    assert.equal(reply.meta('agent'), 'v03');
    assert.equal(reply.meta('route'), 'instruction');
    assert.equal(reply.answer, 'Echo: @legacy status? [agentId=legacy-agent]');
  });

  it('leaves unknown slash commands to the agent', async () => {
    const reply = await ask('spec', '/summary please');
    assert.equal(reply.answer, 'Echo: /summary please');
    assert.equal(reply.meta('target'), undefined);
    assert.equal(reply.meta('route'), undefined);
  });

  it('reports unknown targets as errors', async () => {
    const reply = await call('ask_agent', { target: 'nope', message: 'hi' });
    assert.equal(reply.isError, true);
    assert.match(reply.text, /Unknown target "nope"/);
  });
});

describe('skills (Media Type Schemas extension)', () => {
  it('lists skills with their structured input schema', async () => {
    const reply = await call('get_agent_skills', { agent: 'spec' });
    assert.match(reply.answer ?? '', /^- quote \(Price quote\): Quotes a price for a number of cases\.\n {2}tags: pricing\n {2}structured input: application\/vnd\.example\.rfq\.v1\+json\n {4}schema: \{"type":"object","required":\["cases"\]/);
    assert.match(reply.answer ?? '', /\n- echo \(Echo\): Repeats the message\.$/);
    assert.equal(reply.meta('skills'), '2');
    assert.match(reply.meta('structured input') ?? '', /^yes/);
  });

  it('sends typed input in the canonical mode and returns the typed answer', async () => {
    const reply = await call('ask_agent', { agent: 'spec', message: 'Price for the spring order', skill: 'quote', input: { cases: 12 } });
    assert.equal(reply.meta('skill'), 'quote (typed)');
    assert.equal(
      reply.answer,
      `${QUOTE_TYPE}:\n\`\`\`json\n${JSON.stringify({ quoteId: 'Q-1', cases: 12, activated: true, note: 'Price for the spring order' }, null, 2)}\n\`\`\``,
    );
  });

  it('falls back to a text instruction over v0.3', async () => {
    const reply = await call('ask_agent', { agent: 'v03card', message: 'Price it', skill: 'quote', input: { cases: 2 } });
    assert.equal(reply.meta('skill'), 'quote (instruction)');
    assert.match(reply.answer ?? '', /^Echo: Use your "Price quote" skill \(id quote\)\.\n\nPrice it\n\nInput \(application\/vnd\.example\.rfq\.v1\+json\):\n```json\n\{\n {2}"cases": 2\n\}\n```$/);
  });

  it('passes the skill through as text for agents without a card', async () => {
    const reply = await call('ask_agent', { agent: 'v03', message: 'Price it', skill: 'quote' });
    assert.equal(reply.answer, 'Echo: Use your "quote" skill.\n\nPrice it');
  });

  it('names a plain skill in the text, and rejects unknown skills', async () => {
    const reply = await call('ask_agent', { agent: 'spec', message: 'hi there', skill: 'echo' });
    assert.equal(reply.answer, 'Echo: Use your "Echo" skill (id echo).\n\nhi there');
    const unknown = await call('ask_agent', { agent: 'spec', message: 'x', skill: 'nope' });
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /no skill "nope". Its skills: quote, echo/);
  });
});

describe('sites (one agent, several sign-ins)', () => {
  /** A second MCP client that supports elicitation and answers with `reply`. */
  async function elicitingClient(reply: ElicitResult): Promise<{ client: Client; asked: string[] }> {
    const asked: string[] = [];
    const c = new Client({ name: 'eliciting', version: '0' }, { capabilities: { elicitation: { form: {} } } });
    c.setRequestHandler(ElicitRequestSchema, async (req) => {
      asked.push(req.params.message);
      return reply;
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([createServer(config, profiles).connect(serverTransport), c.connect(clientTransport)]);
    return { client: c, asked };
  }

  it('uses the site parameter and shows the site with the answer', async () => {
    const reply = await ask('multi', 'hello there', { site: 'https://BETA.example.com/x' });
    assert.equal(reply.answer, 'Echo: hello there');
    assert.equal(reply.meta('site'), 'https://beta.example.com');
  });

  it('picks the site named in the message', async () => {
    const reply = await ask('multi', 'On alpha.example.com: what changed?');
    assert.equal(reply.meta('site'), 'https://alpha.example.com');
  });

  it('keeps the site for follow-ups in the same conversation', async () => {
    const first = await ask('multi', 'first', { site: 'beta.example.com' });
    const second = await ask('multi', 'second', { contextId: first.meta('contextId')! });
    assert.equal(second.meta('site'), 'https://beta.example.com');
    const task = await call('get_agent_task', { agent: 'multi', taskId: first.meta('taskId')! });
    assert.equal(task.meta('site'), 'https://beta.example.com');
  });

  it('lets the site parameter pick the agent', async () => {
    const reply = await call('ask_agent', { message: 'which agent?', site: 'alpha.example.com' });
    assert.equal(reply.meta('agent'), 'multi');
    assert.equal(reply.meta('site'), 'https://alpha.example.com');
  });

  it('asks the model to ask the user when the client cannot elicit', async () => {
    const reply = await ask('multi', 'no site here');
    assert.equal(reply.isError, true);
    assert.match(reply.text, /signed in to several sites \(alpha\.example\.com, beta\.example\.com\).*Ask the user which site/s);
    const unknown = await ask('multi', 'x', { site: 'gamma.example.com' });
    assert.match(unknown.text, /has no site "gamma\.example\.com"\. Its sites: alpha\.example\.com, beta\.example\.com/);
  });

  it('asks the user through elicitation when the client supports it', async () => {
    const { client: c, asked } = await elicitingClient({ action: 'accept', content: { site: 'beta.example.com' } });
    const reply = await call('ask_agent', { agent: 'multi', message: 'pick for me' }, c);
    assert.deepEqual(asked, ['Which site should multi use?']);
    assert.equal(reply.answer, 'Echo: pick for me');
    assert.equal(reply.meta('site'), 'https://beta.example.com');
    await c.close();

    const declined = await elicitingClient({ action: 'decline' });
    const none = await call('ask_agent', { agent: 'multi', message: 'pick for me' }, declined.client);
    assert.equal(none.isError, true);
    assert.match(none.text, /No site was chosen, so nothing was sent to multi/);
    await declined.client.close();
  });

  it('refuses a site parameter that an agent without sites cannot check', async () => {
    const reply = await ask('spec', 'hello', { site: 'abc.atlassian.net' });
    assert.equal(reply.isError, true);
    assert.match(reply.text, /signed in to an unknown site, not abc\.atlassian\.net.*"sites" field/s);
  });
});

describe('saved conversations', () => {
  /** The same MCP client restarted: a fresh bridge process on the same configuration (and session file). */
  async function restartedClient(overrides: Partial<Config> = {}, name = 'integration'): Promise<Client> {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name, version: '0' });
    await Promise.all([createServer({ ...config, ...overrides }, profiles).connect(serverTransport), c.connect(clientTransport)]);
    return c;
  }

  it('answers an open question after a restart, routing the reply to the waiting task', async () => {
    const first = await ask('spec', 'please ask me');
    assert.equal(first.meta('state'), 'input-required');
    const contextId = first.meta('contextId')!;
    const taskId = first.meta('taskId')!;

    const restarted = await restartedClient();
    const reply = await call('ask_agent', { agent: 'spec', message: 'KEY-1', contextId }, restarted);
    assert.equal(reply.answer, 'Thanks, noted: KEY-1');
    assert.equal(reply.meta('taskId'), taskId);
    assert.match(reply.meta('note') ?? '', /answering task .* which is waiting for input \(input-required\)/);

    // The task has ended: a message naming it starts a new task in the same conversation.
    const again = await call('ask_agent', { agent: 'spec', message: 'once more', taskId }, restarted);
    assert.equal(again.answer, 'Echo: once more');
    assert.equal(again.meta('contextId'), contextId);
    assert.notEqual(again.meta('taskId'), taskId);
    assert.match(again.meta('note') ?? '', /had ended \(completed\), so this starts a new task in the same conversation/);

    const listed = await call('list_agent_tasks', { agent: 'spec' }, restarted);
    assert.match(listed.answer ?? '', new RegExp(`- spec: "please ask me"\\n  contextId: ${contextId}\\n  task [^:]+: completed`));
    await restarted.close();

    // Another MCP client does not see this client's conversations.
    const other = await restartedClient({}, 'another-client');
    const theirs = await call('list_agent_tasks', { agent: 'spec' }, other);
    assert.doesNotMatch(theirs.text, /please ask me/);
    await other.close();
  });

  it('checks a saved waiting state with the agent before answering into it', async () => {
    const first = await ask('spec', 'please ask me again');
    const contextId = first.meta('contextId')!;
    const taskId = first.meta('taskId')!;
    // Answered elsewhere: the agent finished it, but pretend this file still says it waits.
    await ask('spec', 'KEY-2', { contextId, taskId });
    await new SessionStore(config.sessionsFile).setTaskState({ agent: 'spec' }, taskId, 'input-required');
    const next = await ask('spec', 'a new question', { contextId });
    assert.equal(next.answer, 'Echo: a new question');
    assert.notEqual(next.meta('taskId'), taskId);
    assert.equal(next.meta('note'), undefined);
  });

  it('marks conversations the agent no longer knows (e.g. after a reinstall)', async () => {
    await new SessionStore(config.sessionsFile).record({
      agent: 'spec',
      contextId: 'ghost-context',
      taskId: 'ghost-task',
      state: 'working',
      title: 'from before the reinstall',
      route: 'none',
      routing: {},
    });
    const listed = await call('list_agent_tasks', { agent: 'spec', unfinished: true });
    assert.match(listed.answer ?? '', /"from before the reinstall"\n  contextId: ghost-context\n  task ghost-task: working .*\n  lost: the agent no longer knows this task/);
    const later = await call('list_agent_tasks', { agent: 'spec', unfinished: true });
    assert.doesNotMatch(later.answer ?? later.text, /ghost-context/);
  });

  it('waits for a running task: re-attaching to the stream, or polling', async () => {
    const patient = await restartedClient({ askTimeoutMs: 5_000 });
    for (const agentName of ['spec', 'poll']) {
      const running = await ask(agentName, 'slow one');
      assert.equal(running.meta('state'), 'working', agentName);
      const done = await call('get_agent_task', { agent: agentName, taskId: running.meta('taskId'), wait: true }, patient);
      assert.equal(done.answer, 'Finally done', agentName);
      assert.equal(done.meta('state'), 'completed');
    }
    assert.doesNotMatch(logged, /Could not re-attach/);
    await patient.close();
  });

  it("shows a task's messages on request, oldest first", async () => {
    for (const agentName of ['spec', 'poll']) {
      const first = await ask(agentName, 'please ask me for history');
      await ask(agentName, 'KEY-3', { contextId: first.meta('contextId')!, taskId: first.meta('taskId')! });
      const plain = await call('get_agent_task', { agent: agentName, taskId: first.meta('taskId') });
      assert.doesNotMatch(plain.text, /\[user\]/);
      const withHistory = await call('get_agent_task', { agent: agentName, taskId: first.meta('taskId'), history: true });
      assert.equal(withHistory.answer, 'Thanks, noted: KEY-3', agentName);
      const messages = /The task's messages, oldest first.*\n<agent-answer>\n([\s\S]*?)\n<\/agent-answer>/.exec(withHistory.text)?.[1] ?? '';
      const tag = /^\[user #([0-9a-f]{6})\]$/m.exec(messages)?.[1];
      assert.ok(tag, `${agentName}: labels carry a tag: ${messages}`);
      const asked = messages.indexOf(`[user #${tag}]\nplease ask me for history`);
      const answered = messages.indexOf(`[user #${tag}]\nKEY-3`);
      assert.ok(asked >= 0 && answered > asked, `${agentName}: ${messages}`);
    }
  });

  it('forgets one conversation, or every finished one, of this client only', async () => {
    const sessionsFile = join(dirname(config.sessionsFile), '_forget-sessions.json');
    const mine = await restartedClient({ sessionsFile });
    const done = await call('ask_agent', { agent: 'spec', message: 'finished one' }, mine);
    const waiting = await call('ask_agent', { agent: 'spec', message: 'please ask me, then forget' }, mine);
    assert.equal(waiting.meta('state'), 'input-required');
    const listed = async () => (await call('list_agent_tasks', { refresh: false }, mine)).text;

    assert.match((await call('forget_agent_conversation', {}, mine)).text, /Pass either contextId or finished: true/);
    // A site that is no hostname matches nothing (not the conversations without a site), and says so.
    for (const [tool, args] of [['forget_agent_conversation', { finished: true }], ['list_agent_tasks', { refresh: false }]] as const) {
      const bad = await call(tool, { ...args, site: 'acme' }, mine);
      assert.equal(bad.isError, true, tool);
      assert.match(bad.text, /"acme" is not a site hostname/);
    }
    assert.match(await listed(), new RegExp(done.meta('contextId')!));
    const finished = await call('forget_agent_conversation', { finished: true }, mine);
    assert.match(finished.text, new RegExp(`Forgot 1 conversation; the agents keep their own tasks\\.\\n- spec: ${done.meta('contextId')}`));
    assert.doesNotMatch(await listed(), new RegExp(done.meta('contextId')!));
    assert.match(await listed(), new RegExp(waiting.meta('contextId')!));
    assert.match((await call('forget_agent_conversation', { finished: true }, mine)).text, /No finished conversations to forget/);

    // Another MCP client cannot forget this client's conversation.
    const other = await restartedClient({ sessionsFile }, 'another-client');
    const refused = await call('forget_agent_conversation', { contextId: waiting.meta('contextId') }, other);
    assert.equal(refused.isError, true);
    assert.match(refused.text, /No saved conversation/);
    await other.close();

    const one = await call('forget_agent_conversation', { agent: 'spec', contextId: waiting.meta('contextId') }, mine);
    assert.match(one.text, /Forgot 1 conversation/);
    assert.match(await listed(), /No saved conversations match/);
    // The agent still has the task.
    assert.equal((await call('get_agent_task', { agent: 'spec', taskId: waiting.meta('taskId') }, mine)).meta('state'), 'input-required');
    await mine.close();
  });
});

describe('card refresh', () => {
  it('re-reads the agent card in the background after the TTL, keeping the old one when needed', async () => {
    let clock = 0;
    const fresh = parseProfiles({ agents: { cached: { cardUrl: agent.cardUrl, auth: { type: 'none' } } } });
    const ttlConfig = { ...config, cardTtlMs: 1_000 };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: 'ttl', version: '0' });
    await Promise.all([createServer(ttlConfig, fresh, { now: () => clock }).connect(serverTransport), c.connect(clientTransport)]);
    const settle = async (check: () => boolean): Promise<void> => {
      for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
    };

    const start = agent.cardFetches();
    await call('ask_agent', { message: 'one' }, c);
    await call('ask_agent', { message: 'two' }, c);
    assert.equal(agent.cardFetches() - start, 1, 'cached within the TTL');
    clock = 1_001;
    assert.match((await call('ask_agent', { message: 'three' }, c)).answer ?? '', /Echo: three/);
    await settle(() => agent.cardFetches() - start === 2);
    assert.equal(agent.cardFetches() - start, 2, 'fetched again after the TTL, in the background');

    // A card that now names another endpoint origin is not adopted mid-session.
    const profile = fresh.integrations.get('cached')!;
    profile.endpoint = { url: agent.openUrl.replace('127.0.0.1', 'localhost'), version: '1.0' };
    clock = 2_002;
    assert.match((await call('ask_agent', { message: 'four' }, c)).answer ?? '', /Echo: four/);
    await settle(() => /names another endpoint or authorization server/.test(logged));
    assert.match(logged, /cached@: the agent card now names another endpoint or authorization server \(http:\/\/localhost:/);
    delete profile.endpoint;

    // An unreachable card: the previous connection keeps answering.
    profile.cardUrl = 'http://127.0.0.1:9/card';
    clock = 3_003;
    assert.match((await call('ask_agent', { message: 'five' }, c)).answer ?? '', /Echo: five/);
    await settle(() => /could not refresh the agent card/.test(logged));
    assert.match(logged, /cached@: could not refresh the agent card, keeping the previous one/);
    await c.close();
  });
});

describe('W3C trace context', () => {
  const traceIdOf = (header: string): string => header.split('-')[1]!;

  it('sends one trace per tool call, with a new span per request, and shows it', async () => {
    agent.traceparents.length = 0;
    const reply = await ask('spec', 'trace me');
    const trace = reply.meta('trace')!;
    assert.match(trace, /^[0-9a-f]{32}$/);
    assert.ok(agent.traceparents.length >= 1);
    for (const header of agent.traceparents) assert.match(header, new RegExp(`^00-${trace}-[0-9a-f]{16}-01$`));
    const next = await ask('spec', 'another call');
    assert.notEqual(next.meta('trace'), trace);
  });

  it("continues the MCP client's traceparent", async () => {
    agent.traceparents.length = 0;
    const parent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00';
    const result = (await client.callTool({ name: 'ask_agent', arguments: { agent: 'poll', message: 'traced poll' }, _meta: { traceparent: parent } })) as CallToolResult;
    const meta = result.content.map((c) => (c.type === 'text' ? c.text : '')).at(-1)!;
    assert.match(meta, /^trace: 4bf92f3577b34da6a3ce929d0e0e4736$/m);
    // The send and every poll share the trace; span ids are new.
    assert.ok(agent.traceparents.length >= 2);
    assert.ok(agent.traceparents.every((h) => traceIdOf(h) === '4bf92f3577b34da6a3ce929d0e0e4736' && h.endsWith('-00')));
    assert.ok(!agent.traceparents.some((h) => h.includes('00f067aa0ba902b7')));
  });
});

describe('API-key auth', () => {
  it('sends the header secret', async () => {
    assert.equal((await ask('keyed', 'hello keyed')).answer, 'Echo: hello keyed [agentId=keyed-default]');
  });

  it('reports a rejected key as HTTP 401 with fitting advice', async () => {
    const reply = await ask('badkey', 'hello');
    assert.equal(reply.isError, true);
    assert.match(reply.text, /HTTP 401/);
    assert.match(reply.text, /rejected the API key/);
  });
});

describe('session titles turned off', () => {
  it('lists conversations by start time and keeps no message text on disk', async () => {
    const sessionsFile = join(credentialsDir, '_titles-off.json');
    const connect = async (overrides: Partial<Config>) => {
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const c = new Client({ name: 'integration', version: '0' });
      await Promise.all([createServer({ ...config, sessionsFile, ...overrides }, profiles).connect(serverTransport), c.connect(clientTransport)]);
      return c;
    };
    const titled = await connect({});
    await call('ask_agent', { agent: 'spec', message: 'confidential alpha' }, titled);
    assert.match(await readFile(sessionsFile, 'utf8'), /confidential alpha/);
    await titled.close();

    const untitled = await connect({ sessionTitles: false });
    await call('ask_agent', { agent: 'spec', message: 'confidential beta' }, untitled);
    const listed = await call('list_agent_tasks', { agent: 'spec' }, untitled);
    assert.doesNotMatch(listed.text, /confidential/);
    assert.match(listed.text, /- spec: started \d{4}-\d{2}-\d{2}T/);
    assert.doesNotMatch(await readFile(sessionsFile, 'utf8'), /confidential/);
    await untitled.close();
  });
});

describe('finding agents from one url (static card, A2A tools over MCP)', () => {
  let mcpAgent: McpToolsAgent;
  let host: StaticCardServer;
  let found: Client;

  before(async () => {
    mcpAgent = await startMcpToolsAgent();
    host = await startStaticCardServer();
    // A static card on a loopback host that names the MCP server and its tools.
    host.set('/agents/demo/.well-known/agent-card.json', {
      name: 'Static demo',
      capabilities: {
        extensions: [{ uri: MCP_TOOLS_EXTENSION, required: false, params: { mcpUrl: mcpAgent.url, version: '1.0', tools: toolNames(TOOL_PREFIX, TOOL_SUFFIX), resultEnvelope: 'content-json' } }],
      },
      skills: [{ id: 'comment', name: 'Comment', description: 'Comments on a work item.' }],
    });
    const urlProfiles = parseProfiles({
      agents: {
        // Steps 2 and 3: no static card, so A2A tools over MCP at the url.
        'found-mcp': { url: mcpAgent.url, auth: { type: 'none' } },
        // Steps 1 and 3: a static card naming the MCP tools binding.
        'found-static': { url: `${host.origin}/agents/demo`, auth: { type: 'none' }, allowedOrigins: [new URL(mcpAgent.url).origin] },
        // Steps 1 and 3: the agent's own card, naming its JSON-RPC interface.
        'found-rpc': { url: new URL(agent.cardUrl).origin, auth: { type: 'none' } },
        missing: { url: `${host.origin}/nobody`, auth: { type: 'none' } },
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    found = new Client({ name: 'integration-found', version: '0' });
    // The MCP tools agent completes after two polls, longer than the suite's short ask timeout.
    const patient = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: credentialsDir, A2A_BRIDGE_ASK_TIMEOUT_MS: '10000' });
    await Promise.all([createServer(patient, urlProfiles).connect(serverTransport), found.connect(clientTransport)]);
  });

  after(async () => {
    await found?.close();
    await mcpAgent?.close();
    await host?.close();
  });

  it('reaches an agent through its MCP tools from the MCP URL alone', async () => {
    const reply = await call('ask_agent', { agent: 'found-mcp', message: 'Comment on DEMO-21 that it works' }, found);
    assert.equal(reply.isError, false, reply.text);
    assert.equal(reply.meta('state'), 'completed');
    assert.equal(reply.answer, 'comment 10001 added to work item DEMO-21');
    const skills = await call('get_agent_skills', { agent: 'found-mcp' }, found);
    assert.match(skills.text, /protocol: A2A 1\.0 over MCP tools/);
  });

  it('follows a static card to the MCP server it names, sending no credentials to the card host', async () => {
    const reply = await call('ask_agent', { agent: 'found-static', message: 'Comment on DEMO-22' }, found);
    assert.equal(reply.meta('state'), 'completed', reply.text);
    const listed = await call('list_agents', {}, found);
    assert.match(listed.text, /found-static/);
    assert.ok(host.requests.every((r) => r.method === 'GET' && r.authorization === undefined));
  });

  it("follows an agent's own card to its JSON-RPC interface", async () => {
    const reply = await call('ask_agent', { agent: 'found-rpc', message: 'hello' }, found);
    assert.equal(reply.isError, false, reply.text);
    assert.ok(reply.meta('taskId'));
  });

  it('keeps the current connection when a refreshed card names another MCP server, even on the same origin', async () => {
    let clock = 0;
    const cardPath = '/moving/.well-known/agent-card.json';
    const binding = (mcpUrl: string) => ({
      name: 'Moving demo',
      capabilities: { extensions: [{ uri: MCP_TOOLS_EXTENSION, params: { mcpUrl, tools: toolNames(TOOL_PREFIX, TOOL_SUFFIX) } }] },
    });
    host.set(cardPath, binding(mcpAgent.url));
    const moving = parseProfiles({
      agents: { moving: { url: `${host.origin}/moving`, auth: { type: 'none' }, allowedOrigins: [new URL(mcpAgent.url).origin] } },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: 'moving', version: '0' });
    const patient = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: credentialsDir, A2A_BRIDGE_ASK_TIMEOUT_MS: '10000', A2A_BRIDGE_CARD_TTL_MS: '1000' });
    await Promise.all([createServer(patient, moving, { now: () => clock }).connect(serverTransport), c.connect(clientTransport)]);
    try {
      assert.equal((await call('ask_agent', { message: 'Comment on DEMO-30' }, c)).meta('state'), 'completed');
      // Saved sign-ins are bound to the exact MCP URL, so a new path on the same origin is not adopted either.
      host.set(cardPath, binding(`${mcpAgent.url}/elsewhere`));
      clock = 1_001;
      assert.equal((await call('ask_agent', { message: 'Comment on DEMO-31' }, c)).meta('state'), 'completed');
      for (let i = 0; i < 100 && !/moving@: the agent card now names another endpoint/.test(logged); i++) await new Promise((r) => setTimeout(r, 20));
      assert.match(logged, /moving@: the agent card now names another endpoint or authorization server \(\S+\/mcp\/app\/elsewhere\)/);
      const before = mcpAgent.calls.length;
      assert.equal((await call('ask_agent', { message: 'Comment on DEMO-32' }, c)).meta('state'), 'completed');
      assert.ok(mcpAgent.calls.length > before, 'still served by the first MCP server');
    } finally {
      await c.close();
    }
  });

  it('says what it tried when nothing is found, and looks again on the next call', async () => {
    const probes = () => host.requests.filter((r) => r.path.startsWith('/nobody/.well-known/')).length;
    const first = await call('ask_agent', { agent: 'missing', message: 'hello' }, found);
    assert.equal(first.isError, true);
    assert.match(first.text, /no A2A agent found\. Tried the agent card at \S+\/nobody\/\.well-known\/agent-card\.json \(HTTP 404\), \S+agent\.json \(HTTP 404\)\. At \S+\/nobody, it is not an MCP server/);
    assert.equal(probes(), 2);
    await call('ask_agent', { agent: 'missing', message: 'hello' }, found);
    assert.equal(probes(), 4);
  });
});
