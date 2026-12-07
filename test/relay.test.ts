/**
 * Plain MCP mode over the SDK client: the bridge's fetch (one URL, sign-in,
 * no redirects, safe retries, size bounds), and the relay of progress,
 * cancellation, log messages and tool list changes, end to end through a real
 * MCP client against a local SDK server.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it, mock } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { LoggingMessageNotificationSchema, type CallToolResult, type LoggingMessageNotification, type Progress } from '@modelcontextprotocol/sdk/types.js';
import { loadConfig, type Config } from '../src/config.ts';
import { HttpError, MAX_RESPONSE_BYTES, type FetchFn } from '../src/http.ts';
import { boundedLogData, fanOutProgress, MAX_LOG_DATA_BYTES, progressRelay, PROGRESS_INTERVAL_MS, type CallExtra } from '../src/plain.ts';
import { MAX_TOOL_RESULT_BYTES, PlainMcpClient, siteFetch } from '../src/plain-client.ts';
import { parseProfiles } from '../src/profiles.ts';
import type { RetryPolicy } from '../src/retry.ts';
import { createServer } from '../src/server.ts';
import { startRelayServer, type RelayServer } from './fixtures/relay-mcp-server.ts';

before(() => {
  mock.method(console, 'error', () => undefined);
});

const URL_ = 'https://mcp.example.com/mcp';
const noWait: RetryPolicy = { attempts: 3, baseMs: 1, maxMs: 10, sleep: async () => undefined, random: () => 0 };
const rpc = (method: string, id = 1): string => JSON.stringify({ jsonrpc: '2.0', id, method });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>, what: string, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

/** A fetch answering every request with `answer(n)` (n counts from 1), recording what was sent. */
function fakeFetch(answer: (n: number, init: RequestInit) => Response) {
  const seen: RequestInit[] = [];
  const fetchFn = (async (_url: unknown, init: RequestInit = {}) => {
    seen.push(init);
    return answer(seen.length, init);
  }) as FetchFn;
  return { fetchFn, seen };
}

describe('the bridge’s fetch for a site', () => {
  it('sends only to the site’s URL, before adding credentials', async () => {
    const { fetchFn, seen } = fakeFetch(() => new Response('{}'));
    const f = siteFetch(URL_, undefined, { fetchFn, headers: { 'x-api-key': 'k' } });
    await assert.rejects(f('https://elsewhere.example.com/mcp', { method: 'POST' }), /not the MCP server's URL/);
    assert.equal(seen.length, 0);
    assert.throws(() => siteFetch('http://mcp.example.com/mcp', undefined), /must use https/);
  });

  it('adds the credentials, never follows redirects, and renews the token once on 401', async () => {
    const tokens: string[] = [];
    const auth = { accessToken: async () => 'old', renew: async (rejected?: string) => (tokens.push(rejected ?? ''), { accessToken: 'new' }) };
    const { fetchFn, seen } = fakeFetch((n) => new Response('{}', { status: n === 1 ? 401 : 200 }));
    const res = await siteFetch(URL_, auth, { fetchFn })(URL_, { method: 'POST', body: rpc('tools/list'), headers: { authorization: 'Bearer forged' } });
    assert.equal(res.status, 200);
    assert.deepEqual(tokens, ['old']);
    assert.deepEqual(
      seen.map((i) => new Headers(i.headers).get('authorization')),
      ['Bearer old', 'Bearer new'],
    );
    assert.ok(seen.every((i) => i.redirect === 'error'));
  });

  it('retries only requests that are safe to repeat; a tool call only on 429', async () => {
    const statuses = (status: number) => fakeFetch((n) => new Response('{}', { status: n === 1 ? status : 200 }));
    const send = async (status: number, method: string) => {
      const { fetchFn, seen } = statuses(status);
      const res = await siteFetch(URL_, undefined, { fetchFn, retry: noWait })(URL_, { method: 'POST', body: rpc(method) });
      return { status: res.status, attempts: seen.length };
    };
    assert.deepEqual(await send(503, 'tools/list'), { status: 200, attempts: 2 });
    assert.deepEqual(await send(503, 'tools/call'), { status: 503, attempts: 1 });
    assert.deepEqual(await send(429, 'tools/call'), { status: 200, attempts: 2 });
  });

  it('bounds response bodies: a tool call’s more than others', async () => {
    const big = (bytes: number) => fakeFetch(() => new Response('x'.repeat(bytes), { headers: { 'content-type': 'application/json' } }));
    const read = async (bytes: number, method: string) => {
      const res = await siteFetch(URL_, undefined, big(bytes))(URL_, { method: 'POST', body: rpc(method) });
      return (await res.text()).length;
    };
    await assert.rejects(read(MAX_RESPONSE_BYTES + 1, 'tools/list'), /exceeded/);
    assert.equal(await read(MAX_RESPONSE_BYTES + 1, 'tools/call'), MAX_RESPONSE_BYTES + 1);
    await assert.rejects(read(MAX_TOOL_RESULT_BYTES + 1, 'tools/call'), /exceeded/);
  });

  it('bounds each event of a stream, not a long stream of small events', async () => {
    const stream = (events: string[]) =>
      fakeFetch(() => new Response(events.join(''), { headers: { 'content-type': 'text/event-stream' } }));
    const event = (bytes: number) => `data: ${'x'.repeat(bytes)}\n\n`;
    const read = async (events: string[]) => (await (await siteFetch(URL_, undefined, stream(events))(URL_, { method: 'GET' })).text()).length;
    assert.ok((await read(Array.from({ length: 5 }, () => event(MAX_TOOL_RESULT_BYTES / 4)))) > MAX_TOOL_RESULT_BYTES);
    await assert.rejects(read([event(MAX_TOOL_RESULT_BYTES + 1)]), /An event .* exceeded/);
  });

  it('reports an HTTP failure as the bridge’s HttpError', async () => {
    const { fetchFn } = fakeFetch(() => new Response('{"error":"forbidden"}', { status: 403 }));
    const client = new PlainMcpClient({ url: URL_, version: '1.0' }, undefined, undefined, { fetchFn, retry: noWait });
    await assert.rejects(client.listTools(), (err: unknown) => err instanceof HttpError && err.status === 403);
  });
});

describe('progress and log helpers', () => {
  const recorder = (token: string | number | null = 't') => {
    const sent: Array<Record<string, unknown>> = [];
    const extra = {
      signal: new AbortController().signal,
      _meta: token === null ? {} : { progressToken: token },
      sendNotification: async (n: { params: Record<string, unknown> }) => void sent.push(n.params),
    } as unknown as CallExtra;
    return { extra, sent };
  };

  it('passes progress on with the client’s token, at most every interval, the latest winning', async () => {
    const { extra, sent } = recorder();
    const relay = progressRelay(extra)!;
    relay.push({ progress: 1, total: 4, message: 'one\nline' });
    relay.push({ progress: 2, total: 4 });
    relay.push({ progress: 3, total: 4 });
    assert.deepEqual(sent, [{ progressToken: 't', progress: 1, total: 4, message: 'one line' }]);
    await sleep(PROGRESS_INTERVAL_MS + 30);
    assert.deepEqual(sent.at(-1), { progressToken: 't', progress: 3, total: 4 });
    assert.equal(sent.length, 2);
    // Once the interval has passed, an update goes at once; one right after it waits, and is dropped on stop.
    await sleep(PROGRESS_INTERVAL_MS + 30);
    relay.push({ progress: 4, total: 4 });
    relay.push({ progress: 4, total: 4, message: 'late' });
    relay.stop();
    await sleep(PROGRESS_INTERVAL_MS + 30);
    assert.equal(sent.length, 3);
  });

  it('sends nothing without a progress token', () => {
    assert.equal(progressRelay(recorder(null).extra), undefined);
  });

  it('counts a fan-out’s progress in sites, never going back', () => {
    const pushed: Progress[] = [];
    const progress = fanOutProgress(['eu', 'us'], { push: (p) => pushed.push(p) });
    progress.site('eu', { progress: 1, total: 2, message: 'half' });
    progress.done('us');
    progress.site('eu', { progress: 0, total: 2 });
    progress.site('xx', { progress: 1, total: 1 });
    progress.done('eu');
    assert.deepEqual(pushed, [
      { progress: 0.5, total: 2, message: 'eu: half' },
      { progress: 1.5, total: 2, message: 'eu: half' },
      { progress: 1.5, total: 2, message: 'eu: half' },
      { progress: 2, total: 2, message: 'eu: half' },
    ]);
  });

  it('bounds a log message’s data', () => {
    assert.deepEqual(boundedLogData({ a: 1 }), { a: 1 });
    const cut = boundedLogData('x'.repeat(MAX_LOG_DATA_BYTES * 2)) as string;
    assert.ok(cut.length < MAX_LOG_DATA_BYTES);
    assert.match(cut, /\[cut: \d+ bytes\]$/);
  });
});

describe('plain MCP mode: relay end to end', () => {
  let server: RelayServer;
  let config: Config;
  let dir: string;
  let client: Client;
  const logs: LoggingMessageNotification['params'][] = [];

  before(async () => {
    server = await startRelayServer();
    dir = await mkdtemp(join(tmpdir(), 'a2a-relay-'));
    config = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: dir, A2A_BRIDGE_USER_SITES: join(dir, 'user-sites.json') });
    // apps "never": the fixture's view would add a question of its own after signing in (see apps.test.ts).
    const profiles = parseProfiles({ agents: { relay: { mcpTools: { url: server.url }, mcpMode: 'plain', auth: { type: 'none' }, relay: { apps: 'never' } } } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'relay-test', version: '0' });
    client.setNotificationHandler(LoggingMessageNotificationSchema, (n) => void logs.push(n.params));
    await Promise.all([createServer(config, profiles, { plainStartup: false }).connect(serverTransport), client.connect(clientTransport)]);
    const connected = (await client.callTool({ name: 'relay__connect', arguments: {} })) as CallToolResult;
    assert.equal(connected.isError, undefined, JSON.stringify(connected));
  });
  after(async () => {
    await client?.close();
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('declares logging, and passes on no site log messages until the client sets a level', async () => {
    assert.ok(client.getServerCapabilities()?.logging);
    logs.length = 0;
    await client.callTool({ name: 'relay__slow', arguments: { steps: 1 } });
    await sleep(50);
    assert.deepEqual(logs, []);
  });

  it('passes progress on with the client’s token, and log messages at the level set, labelled with the agent', async () => {
    await client.setLoggingLevel('info');
    logs.length = 0;
    const progress: Progress[] = [];
    const result = (await client.callTool({ name: 'relay__slow', arguments: { steps: 3 } }, undefined, { onprogress: (p) => void progress.push(p) })) as CallToolResult;
    assert.match((result.content[0] as { text: string }).text, /<agent-answer>\ndone\n<\/agent-answer>/);
    assert.deepEqual(
      progress.map((p) => [p.progress, p.total, p.message]),
      [
        [1, 3, 'step 1'],
        [2, 3, 'step 2'],
        [3, 3, 'step 3'],
      ],
    );
    await until(() => logs.length >= 3, 'log messages');
    assert.deepEqual(logs, [1, 2, 3].map((i) => ({ level: 'info', logger: 'relay', data: `step ${i}` })));
  });

  it('cancels the call on the site when the client cancels', async () => {
    const before = server.cancelled;
    const abort = new AbortController();
    const call = client.callTool({ name: 'relay__wait', arguments: {} }, undefined, { signal: abort.signal });
    await until(() => server.waiting > 0, 'the call to start');
    abort.abort();
    await assert.rejects(call);
    await until(() => server.cancelled > before, 'the site to see the cancellation');
  });

  it('lists a site’s tools again when it announces a change, and tells the client', async () => {
    let changed = 0;
    const { ToolListChangedNotificationSchema } = await import('@modelcontextprotocol/sdk/types.js');
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => void changed++);
    server.addTool('added');
    await until(async () => (await client.listTools()).tools.some((t) => t.name === 'relay__added'), 'the added tool', 8_000);
    assert.ok(changed > 0);
    // The standing stream carried the change: a GET request was made.
    assert.ok(server.requests.some((r) => r.method === 'GET'));
  });

  it('starts a new session when the site dropped ours, and repeats the call', async () => {
    const sessions = server.sessions();
    server.dropSessions();
    const result = (await client.callTool({ name: 'relay__slow', arguments: { steps: 1 } })) as CallToolResult;
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.equal(server.sessions(), sessions + 1);
  });
});
