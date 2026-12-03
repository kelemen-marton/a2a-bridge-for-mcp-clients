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
import { isTaskNotFound, sendAndWait, type TokenProvider } from '../src/a2a.ts';
import { connect } from '../src/bridge.ts';
import { loadConfig } from '../src/config.ts';
import {
  A2AToolError,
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
    const { agents } = parseProfiles({
      agents: {
        app: {
          mcpTools: { url: 'https://mcp.example.com/app', toolPrefix: 'app-', toolSuffix: '_development', tools: { GetExtendedAgentCard: 'app-card' } },
        },
      },
    });
    const app = agents.get('app')!;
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

describe('MCP tools: connection', () => {
  it('works without a card when the card tool fails', async () => {
    const agent = await startMcpToolsAgent({ failingCard: true });
    const credentialsDir = await mkdtemp(join(tmpdir(), 'a2a-mcp-tools-'));
    try {
      const profile = parseProfiles({ agents: { app: { mcpTools: { url: agent.url, toolPrefix: TOOL_PREFIX, toolSuffix: TOOL_SUFFIX }, auth: { type: 'none' } } } }).agents.get('app')!;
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
