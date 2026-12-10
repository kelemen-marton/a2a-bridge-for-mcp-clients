/**
 * Findings of the performance review: stream parsing in linear time, cutting before cleaning, shared
 * discovery, batched session writes, tool cache writes and tools/list_changed notifications.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it, mock } from 'node:test';
import { sharedDiscovery } from '../src/bridge.ts';
import { wrapUntrusted } from '../src/format.ts';
import { parseProfiles } from '../src/profiles.ts';
import { SessionStore } from '../src/sessions.ts';
import { sseData } from '../src/sse.ts';

mock.method(console, 'error', () => {});
const dirs: string[] = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});
const tempDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'a2a-perf-'));
  dirs.push(dir);
  return dir;
};

/** A stream of `text` in chunks of `size` bytes. */
function chunked(text: string, size: number): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.subarray(at, (at += size)));
    },
  });
}
const events = async (body: ReadableStream<Uint8Array>, limits = {}): Promise<string[]> => {
  const out: string[] = [];
  for await (const data of sseData(body, limits)) out.push(data);
  return out;
};

describe('performance: SSE reader', () => {
  it('reads a long event arriving in small chunks in linear time', async () => {
    const big = 'x'.repeat(2 * 1024 * 1024);
    const started = performance.now();
    const got = await events(chunked(`data: ${big}\r\n\r\ndata: next\n\n`, 512));
    const elapsed = performance.now() - started;
    assert.deepEqual(got.map((e) => e.length), [big.length, 4]);
    // Quadratic re-scanning took about a second for this; linear takes milliseconds.
    assert.ok(elapsed < 500, `took ${elapsed.toFixed(0)} ms`);
  });

  it('keeps line breaks, \\r\\n split across chunks, multi-line data and a missing final blank line', async () => {
    for (const size of [1, 2, 3, 7, 64]) {
      assert.deepEqual(await events(chunked('data: a\r\ndata: b\r\n\r\n: keep-alive\n\ndata: é\n\ndata: last', size)), ['a\nb', 'é', 'last'], `chunks of ${size}`);
    }
  });

  it('refuses an unfinished line longer than the event limit', async () => {
    await assert.rejects(events(chunked(`data: ${'x'.repeat(5000)}`, 100), { maxEventBytes: 1000 }), /Stream line exceeded 1000 bytes/);
  });
});

describe('performance: cutting before cleaning', () => {
  it('cleans only what is shown, and counts what is cut', () => {
    const text = wrapUntrusted('x'.repeat(1_000_000), '', { maxChars: 100 });
    assert.match(text, /\nx{100}\n\[… 999900 more characters truncated\]\n/);
  });

  it('takes more text when cleaning removes much of it', () => {
    const text = wrapUntrusted(`${'​'.repeat(500)}abcdef`, '', { maxChars: 3 });
    assert.match(text, /\nabc\n\[… 3 more characters truncated\]\n/);
    assert.match(wrapUntrusted(`${'​'.repeat(50)}ab`, '', { maxChars: 3 }), /\nab\n<\/agent-answer>$/);
  });
});

describe('performance: shared discovery', () => {
  it('loads once per key within the TTL, again on reload, and keeps no failures', async () => {
    const fetchFn = (async () => new Response()) as typeof fetch;
    let loads = 0;
    const load = async () => ({ n: ++loads });
    const first = await sharedDiscovery(fetchFn, 'k', 60_000, load);
    const second = await sharedDiscovery(fetchFn, 'k', 60_000, load);
    assert.deepEqual([first, second], [{ n: 1 }, { n: 1 }]);
    second.n = 99;
    assert.deepEqual(await sharedDiscovery(fetchFn, 'k', 60_000, load), { n: 1 }, 'callers get copies');
    assert.deepEqual(await sharedDiscovery(fetchFn, 'k', 60_000, load, true), { n: 2 });
    assert.deepEqual(await sharedDiscovery(fetchFn, 'k', 60_000, load), { n: 2 }, 'a reload serves the others too');
    assert.deepEqual(await sharedDiscovery((async () => new Response()) as typeof fetch, 'k', 60_000, load), { n: 3 }, 'per fetch function');

    let fail = true;
    const flaky = async () => {
      if (fail) throw new Error('down');
      return 'ok';
    };
    await assert.rejects(sharedDiscovery(fetchFn, 'f', 60_000, flaky), /down/);
    fail = false;
    assert.equal(await sharedDiscovery(fetchFn, 'f', 60_000, flaky), 'ok');
  });
});

describe('performance: saved conversations', () => {
  it('saves several task updates in one write', async () => {
    const file = join(await tempDir(), '_sessions.json');
    const sessions = new SessionStore(file);
    const base = { agent: 'rovo', route: 'none' as const, routing: {} };
    await sessions.record({ ...base, contextId: 'c1', taskId: 't1', state: 'working' });
    await sessions.record({ ...base, contextId: 'c2', taskId: 't2', state: 'working' });
    await sessions.updateTasks([
      { key: { agent: 'rovo' }, taskId: 't1', state: 'completed' },
      { key: { agent: 'rovo' }, taskId: 't2', lost: 'the agent no longer knows this task' },
      { key: { agent: 'other' }, taskId: 't1', state: 'failed' },
    ]);
    const all = await sessions.all();
    const byContext = new Map(all.map((s) => [s.contextId, s]));
    assert.equal(byContext.get('c1')!.tasks.at(-1)!.state, 'completed');
    assert.equal(byContext.get('c2')!.lost, 'the agent no longer knows this task');
    assert.equal(byContext.get('c2')!.tasks.at(-1)!.state, 'working');
  });
});

describe('performance: plain MCP tool lists', () => {
  const profile = () =>
    parseProfiles({
      agents: {
        mon: {
          mcpMode: 'plain',
          auth: { type: 'none' },
          sites: { north: { url: 'https://north.example.com/mcp' }, south: { url: 'https://south.example.com/mcp' } },
        },
      },
    }).integrations.get('mon')!;
  const tools = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `t${i}`, inputSchema: { type: 'object' as const } }));

  it('sends one tools/list_changed per burst, and rewrites a cache only when the list changed', async () => {
    const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const { ToolListChangedNotificationSchema } = await import('@modelcontextprotocol/sdk/types.js');
    const { ForwardedMcpServer, toolCacheFile } = await import('../src/plain.ts');
    const { loadConfig } = await import('../src/config.ts');
    const { createServer } = await import('../src/server.ts');

    // The bridge's own server batches the notifications.
    const config = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: await tempDir() });
    const bridgeServer = createServer(config, parseProfiles({ agents: { kb: { cardUrl: 'https://kb.example.com/card.json', auth: { type: 'none' } } } }), { plainStartup: false });
    const options = (bridgeServer.server as unknown as { _options?: { debouncedNotificationMethods?: string[] } })._options;
    assert.ok(options?.debouncedNotificationMethods?.includes('notifications/tools/list_changed'));

    let list = tools(50);
    const server = new McpServer({ name: 't', version: '0' }, { debouncedNotificationMethods: ['notifications/tools/list_changed'] });
    const agent = new ForwardedMcpServer(profile(), {
      server,
      config,
      getBridge: async () => ({ identify: async () => undefined, plain: { tools: undefined, watch: () => undefined, setLoggingLevel: async () => undefined, listTools: async () => list, callTool: async () => ({ content: [] }) } }) as never,
      askForSite: async () => 'north',
      errorResult: (err) => ({ content: [{ type: 'text', text: String(err) }], isError: true }),
      confirm: async () => true,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'c', version: '0' });
    let notified = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      notified++;
    });
    await agent.start({ listInBackground: false });
    await Promise.all([server.connect(st), client.connect(ct)]);
    await agent.refresh('north');
    await agent.refresh('south');
    await new Promise((r) => setImmediate(r));
    // Each site re-registers all 50 tools (the site list changes): still one notification per refresh.
    assert.ok(notified <= 3, `${notified} notifications`);

    const cache = toolCacheFile(config, 'mon', 'north');
    await writeFile(cache, '{"tools": "marker"}');
    await agent.refresh('north');
    assert.equal(await readFile(cache, 'utf8'), '{"tools": "marker"}', 'an unchanged list is not written again');
    list = tools(51);
    await agent.refresh('north');
    assert.equal(JSON.parse(await readFile(cache, 'utf8')).tools.length, 51, 'a changed list is');
    await client.close();
  });
});
