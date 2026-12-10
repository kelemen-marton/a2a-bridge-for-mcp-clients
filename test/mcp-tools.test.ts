/**
 * A2A carried over MCP tools: tool-result parsing, profile validation, the
 * client against a local MCP server (official SDK) whose tools implement the
 * A2A methods, and the bridge end to end through a real MCP client.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it, mock } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { isTaskNotFound, JsonRpcError, sendAndWait, type TokenProvider } from '../src/a2a.ts';
import { connect } from '../src/bridge.ts';
import { loadConfig } from '../src/config.ts';
import type { FetchFn } from '../src/http.ts';
import {
  A2AToolError,
  DiscoveryError,
  errorReason,
  McpProtocolError,
  McpToolError,
  McpToolsClient,
  toolNames,
  toolPayload,
  unwrapContent,
} from '../src/mcp-tools.ts';
import { parseProfiles } from '../src/profiles.ts';
import { createServer } from '../src/server.ts';
import { QUESTION, startMcpToolsAgent, TOOL_PREFIX, TOOL_SUFFIX, type McpToolsAgent } from './fixtures/mcp-tools-agent.ts';

const TOOLS = toolNames(TOOL_PREFIX, TOOL_SUFFIX);
const text = (value: unknown): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const wrapped = (value: unknown): CallToolResult => text({ content: JSON.stringify(value) });
const fast = { sleep: async () => {}, pollIntervalMs: 1, timeoutMs: 10_000 };

let logged = '';
before(() => {
  mock.method(console, 'error', (...args: unknown[]) => {
    logged += `${args.join(' ')}\n`;
  });
});
after(() => mock.restoreAll());

describe('MCP tools: names', () => {
  it('derives tool names from a prefix and suffix', () => {
    assert.deepEqual(toolNames('app-', '_development'), {
      SendMessage: 'app-send-message_development',
      GetTask: 'app-get-task_development',
      CancelTask: 'app-cancel-task_development',
      GetExtendedAgentCard: 'app-describe_development',
    });
  });

  it('lets explicit names override the defaults', () => {
    const names = toolNames('app-', '', { GetExtendedAgentCard: 'agent-card' });
    assert.equal(names.GetExtendedAgentCard, 'agent-card');
    assert.equal(names.SendMessage, 'app-send-message');
  });

  it('rejects names MCP does not allow', () => {
    assert.throws(() => toolNames('bad name '), /not a valid MCP tool name/);
  });
});

describe('MCP tools: results', () => {
  const task = { id: 't1', contextId: 'c1', status: { state: 'TASK_STATE_WORKING' } };

  it("unwraps a gateway's {content: <JSON string>} once or twice", () => {
    assert.deepEqual(unwrapContent({ content: JSON.stringify(task) }, 'x'), task);
    assert.deepEqual(unwrapContent({ content: JSON.stringify({ content: JSON.stringify(task) }) }, 'x'), task);
    assert.deepEqual(unwrapContent(task, 'x'), task);
  });

  it('leaves objects with other fields alone', () => {
    const value = { content: 'hello', other: 1 };
    assert.deepEqual(unwrapContent(value, 'x'), value);
  });

  it('reads plain, wrapped and structured results', () => {
    assert.deepEqual(toolPayload(text({ task }), 'send'), { task });
    assert.deepEqual(toolPayload(wrapped({ task }), 'send'), { task });
    assert.deepEqual(toolPayload({ content: [], structuredContent: { content: JSON.stringify(task) } }, 'get'), task);
  });

  it('maps A2A error names to their JSON-RPC codes', () => {
    const err = (() => {
      try {
        toolPayload(wrapped({ error: { code: 'TASK_NOT_FOUND', message: 'No task t9' } }), 'get');
      } catch (e) {
        return e;
      }
    })();
    assert.ok(err instanceof A2AToolError);
    assert.equal(err.reason, 'TASK_NOT_FOUND');
    assert.equal(err.code, -32001);
    assert.ok(isTaskNotFound(err));
    assert.match(err.message, /^A2A error TASK_NOT_FOUND: No task t9$/);
  });

  it("keeps an agent's own error reasons", () => {
    assert.throws(
      () => toolPayload(wrapped({ error: { code: 'TASK_ENDED', message: 'Task t1 has ended' } }), 'send'),
      (e: unknown) => e instanceof A2AToolError && e.reason === 'TASK_ENDED' && !isTaskNotFound(e),
    );
    assert.equal(errorReason('TaskNotCancelableError'), 'TASK_NOT_CANCELABLE');
    assert.equal(errorReason('UNSUPPORTED_OPERATION'), 'UNSUPPORTED_OPERATION');
  });

  it('reports tool failures and non-JSON text', () => {
    assert.throws(() => toolPayload({ content: [{ type: 'text', text: 'boom' }], isError: true }, 'send'), McpToolError);
    assert.throws(() => toolPayload({ content: [{ type: 'text', text: 'not json' }] }, 'send'), /returned text, not an A2A object/);
    assert.throws(() => toolPayload(wrapped('just a string'), 'send'), /did not return an A2A object/);
  });
});

describe('MCP tools: profiles', () => {
  it('builds the tool map from prefix, suffix and overrides', () => {
    const { integrations } = parseProfiles({
      agents: {
        app: {
          mcpTools: { url: 'https://mcp.example.com/app', toolPrefix: 'app-', toolSuffix: '_development', tools: { GetExtendedAgentCard: 'app-card' } },
        },
      },
    });
    const app = integrations.get('app')!;
    assert.deepEqual(app.mcpTools, {
      url: 'https://mcp.example.com/app',
      version: '1.0',
      tools: { SendMessage: 'app-send-message_development', GetTask: 'app-get-task_development', CancelTask: 'app-cancel-task_development', GetExtendedAgentCard: 'app-card' },
    });
    assert.equal(app.auth.type, 'oauth');
  });

  const invalid: Array<[string, unknown, RegExp]> = [
    ['an http MCP server', { url: 'http://mcp.example.com/app' }, /mcpTools\.url: must be an https URL/],
    ['a bad tool name', { url: 'https://mcp.example.com/app', tools: { GetTask: 'get task' } }, /must be an MCP tool name/],
    ['a bad prefix', { url: 'https://mcp.example.com/app', toolPrefix: 'a/b' }, /toolPrefix/],
    ['unknown methods', { url: 'https://mcp.example.com/app', tools: { ListTasks: 'x' } }, /Unrecognized|ListTasks/i],
  ];
  for (const [label, mcpTools, pattern] of invalid) {
    it(`rejects ${label}`, () => assert.throws(() => parseProfiles({ agents: { a: { mcpTools } } }), pattern));
  }

  it('fills {site} in the MCP URL for each site, and needs a site to do so', async () => {
    const profile = parseProfiles({
      agents: { a: { mcpTools: { url: 'https://{site}/mcp/app' }, auth: { type: 'none' }, sites: ['north.example.com', 'south.example.com'] } },
    }).integrations.get('a')!;
    const config = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: join(tmpdir(), 'a2a-unused') });
    const neverFetch = (async () => {
      throw new Error('no network');
    }) as FetchFn;
    const south = await connect(profile, config, neverFetch, {}, 'south.example.com');
    assert.equal(south.endpoint.url, 'https://south.example.com/mcp/app');
    await assert.rejects(connect(profile, config, neverFetch, {}), /per site.*choose a site/);
  });

  it('rejects mcpTools together with a card, an endpoint or streaming', () => {
    const mcpTools = { url: 'https://mcp.example.com/app' };
    assert.throws(() => parseProfiles({ agents: { a: { mcpTools, cardUrl: 'https://x/card' } } }), /mcpTools replaces cardUrl and endpoint/);
    assert.throws(() => parseProfiles({ agents: { a: { mcpTools, endpoint: { url: 'https://x', version: '1.0' } } } }), /replaces/);
    assert.throws(() => parseProfiles({ agents: { a: { mcpTools, streaming: true } } }), /streaming is not available over MCP tools/);
  });
});

describe('MCP tools: client', () => {
  let agent: McpToolsAgent;
  let client: McpToolsClient;
  before(async () => {
    agent = await startMcpToolsAgent();
    client = new McpToolsClient({ url: agent.url, version: '1.0', transport: 'mcp-tools' }, TOOLS, undefined, { label: 'demo' });
  });
  after(() => agent.close());

  it('fetches the card from the card tool', async () => {
    const card = (await client.getExtendedCard()) as { name: string; skills: unknown[] };
    assert.equal(card.name, 'Demo work item agent');
    assert.equal(card.skills.length, 1);
  });

  it('asks for input, then completes the task when answered on it', async () => {
    const first = await sendAndWait(client, { text: 'Please comment that the hand-off arrived' }, fast);
    assert.equal(first.kind, 'task');
    if (first.kind !== 'task') return;
    assert.equal(first.task.state, 'input-required');
    assert.equal(first.task.statusText, QUESTION);

    const before = agent.calls.length;
    const second = await sendAndWait(client, { text: 'DEMO-3', taskId: first.task.id, contextId: first.task.contextId! }, fast);
    assert.ok(second.kind === 'task');
    assert.equal(second.task.id, first.task.id);
    assert.equal(second.task.state, 'completed');
    assert.equal(second.task.artifactText, 'comment 10001 added to work item DEMO-3');
    // send (submitted), then polls: working, completed.
    assert.deepEqual(
      agent.calls.slice(before).map((c) => c.tool),
      [TOOLS.SendMessage, TOOLS.GetTask, TOOLS.GetTask],
    );
    assert.deepEqual(agent.calls[before]!.args, { message: 'DEMO-3', contextId: first.task.contextId, taskId: first.task.id });
  });

  it('completes directly when the message names a work item', async () => {
    const result = await sendAndWait(client, { text: 'Comment on DEMO-7 that it works' }, fast);
    assert.ok(result.kind === 'task');
    assert.equal(result.task.state, 'completed');
    assert.match(result.task.artifactText, /DEMO-7/);
  });

  it('cancels a task that waits for input', async () => {
    const first = await client.sendMessage({ text: 'Please comment' });
    assert.ok(first.kind === 'task');
    const canceled = await client.cancelTask(first.task.id);
    assert.equal(canceled.state, 'canceled');
    assert.equal((await client.getTask(first.task.id)).state, 'canceled');
    await assert.rejects(client.cancelTask(first.task.id), (e: unknown) => e instanceof A2AToolError && e.reason === 'TASK_NOT_CANCELABLE');
    await assert.rejects(client.sendMessage({ text: 'DEMO-1', taskId: first.task.id }), /A2A error TASK_ENDED/);
  });

  it('reports unknown tasks as A2A TaskNotFound', async () => {
    await assert.rejects(client.getTask('nope'), (e: unknown) => isTaskNotFound(e));
  });

  it('uses one MCP session, and starts a new one when the server drops it', async () => {
    const sessions = agent.sessions();
    await client.getExtendedCard();
    assert.equal(agent.sessions(), sessions);
    agent.dropSessions();
    const card = (await client.getExtendedCard()) as { name: string };
    assert.equal(card.name, 'Demo work item agent');
    assert.equal(agent.sessions(), sessions + 1);
    assert.match(logged, /demo: the MCP server ended the session/);
  });

  it('does not send metadata to a tool that does not declare it, nor typed input', async () => {
    const before = agent.calls.length;
    await client.sendMessage({ text: 'Comment on DEMO-2', metadata: { agentId: 'x' } });
    assert.deepEqual(Object.keys(agent.calls[before]!.args).sort(), ['message']);
    assert.match(logged, /takes no metadata/);
    await assert.rejects(client.sendMessage({ text: 'x', data: { mediaType: 'application/json', value: {} } }), /cannot be sent over MCP tools/);
    await assert.rejects(client.streamMessage(), /Streaming is not available/);
  });

  it('names the missing tool and what the server offers', async () => {
    const wrong = new McpToolsClient({ url: agent.url, version: '1.0' }, toolNames(TOOL_PREFIX, '_production'), undefined);
    await assert.rejects(
      wrong.getTask('t1'),
      (e: unknown) => e instanceof McpProtocolError && /no tool demo-get-task_production .*demo-get-task_test/.test(e.message),
    );
  });

  it('refuses a cleartext MCP server that is not on loopback', () => {
    assert.throws(() => new McpToolsClient({ url: 'http://mcp.example.com/app', version: '1.0' }, TOOLS, undefined), /must use https/);
  });
});

describe('MCP tools: client variants', () => {
  it('reads plain JSON responses without the gateway wrapping, and sends declared metadata', async () => {
    const agent = await startMcpToolsAgent({ wrap: false, json: true, acceptsMetadata: true });
    try {
      const client = new McpToolsClient({ url: agent.url, version: '1.0' }, TOOLS, undefined);
      const result = await sendAndWait(client, { text: 'Comment on DEMO-4', metadata: { agentId: 'x' } }, fast);
      assert.ok(result.kind === 'task' && result.task.state === 'completed');
      assert.deepEqual(agent.calls[0]!.args, { message: 'Comment on DEMO-4', metadata: { agentId: 'x' } });
    } finally {
      await agent.close();
    }
  });

  it('sends the bearer token, and renews it once after a 401', async () => {
    const agent = await startMcpToolsAgent({ token: 'fresh' });
    try {
      let renewals = 0;
      const auth: TokenProvider = {
        accessToken: async () => (renewals ? 'fresh' : 'stale'),
        renew: async (rejected) => {
          assert.equal(rejected, 'stale');
          renewals++;
          return { accessToken: 'fresh' };
        },
      };
      const client = new McpToolsClient({ url: agent.url, version: '1.0' }, TOOLS, auth);
      const card = (await client.getExtendedCard()) as { name: string };
      assert.equal(card.name, 'Demo work item agent');
      assert.equal(renewals, 1);
      assert.deepEqual(
        agent.requests.map((r) => [r.method, r.authorization]),
        [
          ['initialize', 'Bearer stale'],
          ['initialize', 'Bearer fresh'],
          ['notifications/initialized', 'Bearer fresh'],
          ['tools/list', 'Bearer fresh'],
          ['tools/call', 'Bearer fresh'],
        ],
      );
      // Requests after initialize carry the session and protocol version.
      assert.ok(agent.requests.slice(2).every((r) => r.session));
    } finally {
      await agent.close();
    }
  });
});

// ---------------------------------------------------------------- A scripted MCP server, for edge cases

interface Rpc {
  method: string;
  id?: number;
  params?: { name?: string; arguments?: Record<string, unknown>; cursor?: string };
}
const INIT = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'scripted', version: '1' } };
const tool = (name: string, props: string[] = []) => ({
  name,
  inputSchema: { type: 'object', properties: Object.fromEntries(props.map((p) => [p, { type: 'string' }])) },
});
const CARD = { name: 'Scripted agent' };
const TASK = { id: 't1', contextId: 'c1', status: { state: 'TASK_STATE_COMPLETED' } };
/** Waits `ms`, or rejects when `signal` aborts (as fetch does). */
const delay = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason);
    });
  });

/** A fetch that answers MCP requests with `answer` (a result, or a whole Response); sessions are s1, s2, ... */
function scripted(answer: (rpc: Rpc, signal: AbortSignal) => unknown) {
  const seen: Rpc[] = [];
  let sessions = 0;
  const fetchFn = (async (_url: unknown, init?: RequestInit) => {
    const rpc = JSON.parse(String(init!.body)) as Rpc;
    seen.push(rpc);
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    const out = await answer(rpc, init!.signal!);
    if (out instanceof Response) return out;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (rpc.method === 'initialize') headers['mcp-session-id'] = `s${++sessions}`;
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: out }), { headers });
  }) as FetchFn;
  return { fetchFn, seen, sessions: () => sessions };
}
/** The usual answers: every configured tool, the card, a completed task. */
const usual = (rpc: Rpc, sendProps: string[] = ['message']): unknown => {
  if (rpc.method === 'initialize') return INIT;
  if (rpc.method === 'tools/list') return { tools: Object.values(TOOLS).map((n) => tool(n, n === TOOLS.SendMessage ? sendProps : ['taskId'])) };
  if (rpc.params?.name === TOOLS.GetExtendedAgentCard) return text(CARD);
  return text(rpc.params?.name === TOOLS.SendMessage ? { task: TASK } : TASK);
};
const notFound = () => new Response('{"jsonrpc":"2.0","id":null,"error":{"code":-32001,"message":"Session not found"}}', { status: 404 });
const scriptedClient = (fetchFn: FetchFn, requestTimeoutMs?: number) =>
  new McpToolsClient({ url: 'http://127.0.0.1:1/mcp', version: '1.0' }, TOOLS, undefined, {
    fetchFn,
    label: 'scripted',
    ...(requestTimeoutMs ? { requestTimeoutMs } : {}),
  });

describe('MCP tools: protocol edge cases', () => {
  it('keeps MCP errors apart from A2A errors with the same code', async () => {
    // -32001 is a request timeout in MCP, but TaskNotFound in A2A.
    const server = scripted((rpc) =>
      rpc.method === 'tools/call'
        ? new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -32001, message: 'Request timed out' } }), {
            headers: { 'content-type': 'application/json' },
          })
        : usual(rpc),
    );
    await assert.rejects(scriptedClient(server.fetchFn).getTask('t1'), (e: unknown) => {
      assert.ok(e instanceof McpProtocolError);
      assert.equal(e.code, -32001);
      assert.ok(!(e instanceof JsonRpcError));
      assert.ok(!isTaskNotFound(e));
      return true;
    });
  });

  it('stops listing tools once every configured tool is found, and keeps few of the others', async () => {
    const others = Array.from({ length: 50 }, (_, i) => tool(`other-${i}`));
    const pages = [
      { tools: [...others, tool(TOOLS.SendMessage), tool(TOOLS.GetTask)], nextCursor: 'p2' },
      { tools: [tool(TOOLS.CancelTask), tool(TOOLS.GetExtendedAgentCard)], nextCursor: 'p3' },
      { tools: [tool('never-read')] },
    ];
    const server = scripted((rpc) => (rpc.method === 'tools/list' ? pages[rpc.params?.cursor ? Number(rpc.params.cursor.slice(1)) - 1 : 0] : usual(rpc)));
    const card = (await scriptedClient(server.fetchFn).getExtendedCard()) as { name: string };
    assert.equal(card.name, 'Scripted agent');
    assert.equal(server.seen.filter((r) => r.method === 'tools/list').length, 2);
  });

  it('reads at most 20 pages of tools, and names at most 30 others when a tool is missing', async () => {
    let page = 0;
    const server = scripted((rpc) =>
      rpc.method === 'tools/list' ? { tools: Array.from({ length: 10 }, (_, i) => tool(`p${page}-t${i}`)), nextCursor: `c${++page}` } : usual(rpc),
    );
    await assert.rejects(scriptedClient(server.fetchFn).getTask('t1'), (e: unknown) => {
      assert.ok(e instanceof McpProtocolError);
      const offered = /Its tools: (.*)$/.exec(e.message)![1]!.split(', ');
      assert.equal(offered.length, 30);
      return true;
    });
    assert.equal(server.seen.filter((r) => r.method === 'tools/list').length, 20);
  });

  it("bounds session setup by the caller's timeout", async () => {
    const server = scripted(async (rpc, signal) => {
      if (rpc.method === 'tools/list') await delay(60_000, signal);
      return usual(rpc);
    });
    const started = Date.now();
    await assert.rejects(scriptedClient(server.fetchFn, 5_000).getTask('t1', {}, { timeoutMs: 50 }), { name: 'TimeoutError' });
    assert.ok(Date.now() - started < 2_000);
  });

  it('gives session setup one deadline, not one per request', async () => {
    // Each request fits the 300 ms request timeout; together they do not.
    const server = scripted(async (rpc, signal) => {
      await delay(200, signal);
      return usual(rpc);
    });
    await assert.rejects(scriptedClient(server.fetchFn, 300).getExtendedCard(), { name: 'TimeoutError' });
  });

  it('starts a new session when the old one expires during setup', async () => {
    const server = scripted((rpc) => (rpc.method === 'tools/list' && server.sessions() === 1 ? notFound() : usual(rpc)));
    const card = (await scriptedClient(server.fetchFn).getExtendedCard()) as { name: string };
    assert.equal(card.name, 'Scripted agent');
    assert.equal(server.sessions(), 2);
  });

  it('re-sends a message after a session expiry with the same messageId, where the tool takes one', async () => {
    let expired = false;
    const server = scripted((rpc) => {
      if (rpc.method === 'tools/call' && !expired) {
        expired = true;
        return notFound();
      }
      return usual(rpc, ['message', 'messageId']);
    });
    const result = await scriptedClient(server.fetchFn).sendMessage({ text: 'hello' });
    assert.ok(result.kind === 'task');
    const sends = server.seen.filter((r) => r.method === 'tools/call').map((r) => r.params!.arguments!);
    assert.equal(sends.length, 2);
    assert.match(String(sends[0]!['messageId']), /^[0-9a-f-]{36}$/);
    assert.equal(sends[1]!['messageId'], sends[0]!['messageId']);
    assert.equal(server.sessions(), 2);
  });

  it('does not re-send a message on other failures', async () => {
    const server = scripted((rpc) => (rpc.method === 'tools/call' ? new Response('busy', { status: 503 }) : usual(rpc)));
    await assert.rejects(scriptedClient(server.fetchFn).sendMessage({ text: 'hello' }), /503/);
    assert.equal(server.seen.filter((r) => r.method === 'tools/call').length, 1);
  });
});

describe('MCP tools: finding the tools', () => {
  const discovering = (fetchFn: FetchFn) =>
    new McpToolsClient({ url: 'http://127.0.0.1:1/mcp', version: '1.0', transport: 'mcp-tools' }, undefined, undefined, { fetchFn, label: 'found' });

  it('reads every page of tools, and keeps the send tool\'s arguments', async () => {
    const pages = [
      { tools: [tool('other-1'), tool(TOOLS.SendMessage, ['message', 'messageId'])], nextCursor: 'p2' },
      { tools: [tool(TOOLS.GetTask), tool(TOOLS.CancelTask), tool(TOOLS.GetExtendedAgentCard)], nextCursor: 'p3' },
      { tools: [tool('other-2')] },
    ];
    const server = scripted((rpc) => (rpc.method === 'tools/list' ? pages[rpc.params?.cursor ? Number(rpc.params.cursor.slice(1)) - 1 : 0] : usual(rpc)));
    const client = discovering(server.fetchFn);
    await client.sendMessage({ text: 'hello' });
    assert.deepEqual(client.tools, TOOLS);
    assert.equal(server.seen.filter((r) => r.method === 'tools/list').length, 3);
    assert.match(String(server.seen.find((r) => r.method === 'tools/call')!.params!.arguments!['messageId']), /^[0-9a-f-]{36}$/);
  });

  it('refuses to guess between several sets of tools, and tries again on the next call', async () => {
    const other = toolNames('', '_prod');
    const server = scripted((rpc) =>
      rpc.method === 'tools/list' ? { tools: [...Object.values(TOOLS), ...Object.values(other)].map((n) => tool(n)) } : usual(rpc),
    );
    const client = discovering(server.fetchFn);
    for (let i = 0; i < 2; i++) {
      await assert.rejects(client.getTask('t1'), (e: unknown) => {
        assert.ok(e instanceof DiscoveryError);
        assert.match(e.message, /several sets of A2A tools \(.*send-message.*\); name one with mcpTools \(url, toolPrefix and toolSuffix\) instead of url/);
        return true;
      });
    }
    assert.equal(server.sessions(), 2);
    assert.equal(client.tools, undefined);
  });

  it('reports a server without A2A tools', async () => {
    const server = scripted((rpc) => (rpc.method === 'tools/list' ? { tools: [tool('search'), tool('fetch')] } : usual(rpc)));
    await assert.rejects(discovering(server.fetchFn).getTask('t1'), /found: no A2A agent found\. At http:\/\/127\.0\.0\.1:1\/mcp, it offers no A2A tools/);
  });
});

describe('MCP tools: connection', () => {
  it('works without a card when the card tool fails', async () => {
    const agent = await startMcpToolsAgent({ failingCard: true });
    const credentialsDir = await mkdtemp(join(tmpdir(), 'a2a-mcp-tools-'));
    try {
      const profile = parseProfiles({ agents: { app: { mcpTools: { url: agent.url, toolPrefix: TOOL_PREFIX, toolSuffix: TOOL_SUFFIX }, auth: { type: 'none' } } } }).integrations.get('app')!;
      const bridge = await connect(profile, loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: credentialsDir }));
      assert.equal(bridge.streaming, false);
      assert.equal(bridge.endpoint.transport, 'mcp-tools');
      const resolved = await bridge.resolved();
      assert.equal(resolved.hasCard, false);
      assert.equal(resolved.streaming, false);
      const result = await sendAndWait(bridge.client, { text: 'Comment on DEMO-8' }, fast);
      assert.ok(result.kind === 'task' && result.task.state === 'completed');
    } finally {
      await agent.close();
      await rm(credentialsDir, { recursive: true, force: true });
    }
  });
});

describe('MCP tools: through the bridge', () => {
  let agent: McpToolsAgent;
  let client: Client;
  let credentialsDir: string;

  before(async () => {
    agent = await startMcpToolsAgent();
    credentialsDir = await mkdtemp(join(tmpdir(), 'a2a-mcp-tools-'));
    const profiles = parseProfiles({
      agents: {
        app: {
          description: 'A work item agent reached through MCP tools.',
          mcpTools: { url: agent.url, toolPrefix: TOOL_PREFIX, toolSuffix: TOOL_SUFFIX },
          auth: { type: 'none' },
          targets: { helper: { tenant: 'helper', metadata: { agentId: 'helper' } } },
        },
      },
    });
    const config = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: credentialsDir, A2A_BRIDGE_ASK_TIMEOUT_MS: '10000' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'mcp-tools-test', version: '0' });
    await Promise.all([createServer(config, profiles).connect(serverTransport), client.connect(clientTransport)]);
  });

  after(async () => {
    await client?.close();
    await agent?.close();
    await rm(credentialsDir, { recursive: true, force: true });
  });

  const call = async (name: string, args: Record<string, unknown>) => {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    const blocks = result.content.map((c) => (c.type === 'text' ? c.text : ''));
    const metaBlock = blocks.length > 1 ? blocks.at(-1)! : '';
    return {
      isError: result.isError === true,
      text: blocks.join('\n'),
      answer: /<agent-answer>\n([\s\S]*?)\n<\/agent-answer>/.exec(blocks[0] ?? '')?.[1],
      meta: (key: string) => new RegExp(`^${key}: (.+)$`, 'm').exec(metaBlock)?.[1],
    };
  };

  it('runs a conversation: input required, answered on the same task, completed', async () => {
    const first = await call('ask_agent', { agent: 'app', message: 'Please comment that the hand-off arrived' });
    assert.equal(first.isError, false, first.text);
    assert.equal(first.meta('state'), 'input-required');
    assert.equal(first.answer, QUESTION);
    const contextId = first.meta('contextId')!;
    const taskId = first.meta('taskId')!;

    // The waiting task is answered from the contextId alone.
    const second = await call('ask_agent', { agent: 'app', message: 'DEMO-3', contextId });
    assert.equal(second.meta('state'), 'completed', second.text);
    assert.equal(second.meta('taskId'), taskId);
    assert.equal(second.answer, 'comment 10001 added to work item DEMO-3');
  });

  it('cancels a waiting task and reads it back', async () => {
    const first = await call('ask_agent', { agent: 'app', message: 'Please comment' });
    const taskId = first.meta('taskId')!;
    const canceled = await call('cancel_agent_task', { agent: 'app', taskId });
    assert.equal(canceled.meta('state'), 'canceled');
    assert.equal((await call('get_agent_task', { agent: 'app', taskId })).meta('state'), 'canceled');
  });

  it('lists skills from the card tool and names the transport', async () => {
    const skills = await call('get_agent_skills', { agent: 'app' });
    assert.match(skills.text, /- comment \(Comment\): Adds a comment to a work item\./);
    assert.match(skills.text, /protocol: A2A 1\.0 over MCP tools/);
  });

  it('routes targets by text instruction, since tenants cannot be carried', async () => {
    const before = agent.calls.length;
    const reply = await call('ask_agent', { agent: 'app', target: 'helper', message: 'Comment on DEMO-5' });
    assert.equal(reply.meta('route'), 'instruction');
    assert.match(logged, /app\/helper: tenant routing cannot be carried over MCP tools/);
    assert.deepEqual(agent.calls[before]!.args, { message: '@helper Comment on DEMO-5' });
  });
});
