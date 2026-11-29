/**
 * End-to-end: a real MCP client talks to the bridge (in process), which talks
 * to a real A2A agent built on the official SDK over loopback HTTP.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it, mock } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { loadConfig } from '../src/config.ts';
import { parseProfiles } from '../src/profiles.ts';
import { createServer } from '../src/server.ts';
import { startTestAgent, TEST_API_KEY, type TestAgent } from './fixtures/a2a-test-agent.ts';

const SLOW_MS = 1_500;
const ASK_TIMEOUT_MS = 700;

let agent: TestAgent;
let client: Client;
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

  const profiles = parseProfiles({
    default: 'spec',
    agents: {
      spec: { cardUrl: agent.cardUrl, auth: { type: 'none' } },
      poll: { cardUrl: agent.cardUrl, streaming: false, auth: { type: 'none' } },
      v03: { endpoint: { url: agent.openUrl, version: '0.3' }, streaming: true, auth: { type: 'none' } },
      quirk: { cardUrl: agent.cardUrl, auth: { type: 'none' }, quirks: { streamDeltasWithoutAppend: true } },
      keyed: {
        endpoint: { url: agent.keyedUrl, version: '1.0' },
        streaming: true,
        auth: { type: 'header', name: 'X-Api-Key', valueEnv: 'A2A_BRIDGE_SECRET_TEST' },
      },
      badkey: {
        endpoint: { url: agent.keyedUrl, version: '1.0' },
        streaming: true,
        auth: { type: 'header', name: 'X-Api-Key', valueEnv: 'A2A_BRIDGE_SECRET_WRONG' },
      },
    },
  });
  const config = loadConfig({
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

async function call(name: string, args: Record<string, unknown>): Promise<Reply> {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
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

describe('API-key auth', () => {
  it('sends the header secret', async () => {
    assert.equal((await ask('keyed', 'hello keyed')).answer, 'Echo: hello keyed');
  });

  it('reports a rejected key as HTTP 401 with fitting advice', async () => {
    const reply = await ask('badkey', 'hello');
    assert.equal(reply.isError, true);
    assert.match(reply.text, /HTTP 401/);
    assert.match(reply.text, /rejected the API key/);
  });
});
