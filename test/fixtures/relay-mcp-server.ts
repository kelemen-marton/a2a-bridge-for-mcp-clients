/**
 * A local MCP server on the official SDK, for plain mode's relay: it sends
 * progress and log messages during a call, notices cancellation, changes its
 * tool list on request (announced on the standing stream), and can drop its
 * sessions. Tools:
 *
 *   slow({ steps })  progress and an info log message per step, then "done"
 *   wait()           runs until cancelled, then records it
 *   ask()            asks the user (form elicitation), returns the answer as JSON
 *   ask-url()        asks the user to open a URL (URL elicitation)
 *   think()          asks the client's model (sampling), returns its reply as JSON
 *
 * `askOutside()` asks a question while no call runs, on the standing stream.
 *
 * Resources: `notes://readme` (text), `ui://notes/chart.html` (an MCP Apps view, shown by the tool `chart`;
 * `chart-data` is for views only), `notes://logo` (PNG), `notes://page` (HTML), the template
 * `notes://item/{id}` (with completions for `id`), and the tool `link()` returning a link to the readme.
 * Prompts: `summarise({ topic })` (with completions for `topic`). `touch()` announces readme updated.
 */
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { completable } from '@modelcontextprotocol/sdk/server/completable.js';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SubscribeRequestSchema, UnsubscribeRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

export interface RelayServer {
  url: string;
  /** Calls of `wait` that were cancelled. */
  cancelled: number;
  /** Calls of `wait` running now. */
  waiting: number;
  /** HTTP requests: method and JSON-RPC method (POST). */
  requests: Array<{ method: string; rpc?: string }>;
  /** Sessions started. */
  sessions(): number;
  /** Adds a tool to every session's server (each announces tools/list_changed). */
  addTool(name: string): void;
  dropSessions(): void;
  /** Asks the user a question outside any call; resolves with the error the client answered (or the answer). */
  askOutside(): Promise<string>;
  /** The URL ask-url sends (default https). */
  askUrl: string;
  /** Resource subscriptions the sessions received. */
  subscribed: string[];
  /** Announces that notes://readme changed, to every session. */
  touch(): Promise<void>;
  close(): Promise<void>;
}

const readBody = async (req: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : undefined;
};

export async function startRelayServer({ stepMs = 150 }: { stepMs?: number } = {}): Promise<RelayServer> {
  const transports = new Map<string, StreamableHTTPServerTransport>();
  const servers = new Set<McpServer>();
  const extraTools: string[] = [];
  let started = 0;

  const state: RelayServer = {
    url: '',
    cancelled: 0,
    waiting: 0,
    requests: [],
    sessions: () => started,
    askUrl: 'https://auth.example.com/connect?x=1',
    subscribed: [],
    touch: async () => {
      for (const server of servers) await server.server.sendResourceUpdated({ uri: 'notes://readme' }).catch(() => undefined);
    },
    askOutside: async () => {
      const server = [...servers].at(-1)!;
      try {
        return JSON.stringify(await server.server.elicitInput({ message: 'Out of the blue?', requestedSchema: { type: 'object', properties: {} } }));
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    },
    addTool: (name) => {
      extraTools.push(name);
      for (const server of servers) register(server, name);
    },
    dropSessions: () => {
      for (const t of transports.values()) void t.close();
      transports.clear();
    },
    close: async () => {
      for (const t of transports.values()) await t.close();
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };

  const register = (server: McpServer, name: string): void => {
    server.registerTool(name, { description: `Added later: ${name}.` }, async () => ({ content: [{ type: 'text' as const, text: name }] }));
  };

  const build = (): McpServer => {
    const server = new McpServer({ name: 'relay', version: '1.0.0' }, { capabilities: { logging: {}, resources: { subscribe: true } } });
    server.registerResource('readme', 'notes://readme', { description: 'The readme.\u200b', mimeType: 'text/plain' }, async (uri) => ({
      contents: [{ uri: uri.href, mimeType: 'text/plain', text: 'Read me.' }],
    }));
    server.registerResource('logo', 'notes://logo', { mimeType: 'image/png' }, async (uri) => ({
      contents: [{ uri: uri.href, mimeType: 'image/png', blob: Buffer.from('png').toString('base64') }],
    }));
    server.registerResource('page', 'notes://page', { mimeType: 'text/html' }, async (uri) => ({
      contents: [{ uri: uri.href, mimeType: 'text/html', text: '<script>alert(1)</script>' }],
    }));
    server.registerResource(
      'item',
      new ResourceTemplate('notes://item/{id}', { list: undefined, complete: { id: (value) => ['alpha', 'beta', 'gamma'].filter((v) => v.startsWith(value)) } }),
      { description: 'An item.' },
      async (uri, { id }) => ({ contents: [{ uri: uri.href, mimeType: 'text/plain', text: `Item ${String(id)}.` }] }),
    );
    server.registerPrompt(
      'summarise',
      { description: 'Summarises a topic.', argsSchema: { topic: completable(z.string(), (value) => ['jira', 'confluence'].filter((v) => v.startsWith(value))) } },
      ({ topic }) => ({ messages: [{ role: 'user', content: { type: 'text', text: `Summarise ${topic}.` } }] }),
    );
    // An MCP Apps view, a tool that shows it, and a tool only views may call.
    server.registerResource('chart-view', 'ui://notes/chart.html', { mimeType: 'text/html;profile=mcp-app' }, async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'text/html;profile=mcp-app',
          text: '<!doctype html><html><head><title>Chart</title></head><body>chart</body></html>',
          _meta: { ui: { csp: { connectDomains: ['https://api.example.com'] }, domain: 'notes.example.com', prefersBorder: true } },
        },
      ],
    }));
    server.registerResource('chart-script', 'ui://notes/chart.js', { mimeType: 'text/javascript' }, async (uri) => ({
      contents: [{ uri: uri.href, mimeType: 'text/javascript', text: 'if (a < b) draw("<agent-answer>");', _meta: { x: 1 } }],
    }));
    server.registerTool('chart', { description: 'Shows a chart.', _meta: { ui: { resourceUri: 'ui://notes/chart.html' } } }, async () => ({
      content: [{ type: 'text' as const, text: 'chart' }],
    }));
    server.registerTool('chart-data', { description: 'Data for the chart view.', _meta: { ui: { visibility: ['app'] } } }, async () => ({
      content: [{ type: 'text' as const, text: 'data' }],
    }));
    server.registerTool('link', { description: 'Links the readme.' }, async () => ({
      content: [{ type: 'resource_link' as const, uri: 'notes://readme', name: 'readme', mimeType: 'text/plain' }],
    }));
    server.server.setRequestHandler(SubscribeRequestSchema, async (request) => {
      state.subscribed.push(request.params.uri);
      return {};
    });
    server.server.setRequestHandler(UnsubscribeRequestSchema, async () => ({}));
    server.registerTool('slow', { description: 'Reports progress.', inputSchema: { steps: z.number() }, annotations: { readOnlyHint: true } }, async ({ steps }, extra) => {
      const token = extra._meta?.progressToken;
      for (let i = 1; i <= steps; i++) {
        if (token !== undefined) {
          await extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: i, total: steps, message: `step ${i}` } });
        }
        await server.server.sendLoggingMessage({ level: 'info', logger: 'slow', data: `step ${i}` }, extra.sessionId);
        await server.server.sendLoggingMessage({ level: 'debug', logger: 'slow', data: `detail ${i}` }, extra.sessionId);
        await new Promise((r) => setTimeout(r, stepMs));
      }
      return { content: [{ type: 'text' as const, text: 'done' }] };
    });
    server.registerTool('wait', { description: 'Runs until cancelled.' }, async (extra) => {
      state.waiting++;
      await new Promise<void>((resolve) => extra.signal.addEventListener('abort', () => resolve(), { once: true }));
      state.waiting--;
      state.cancelled++;
      return { content: [{ type: 'text' as const, text: 'cancelled' }] };
    });
    server.registerTool('ask', { description: 'Asks the user.' }, async (extra) => {
      const answer = await server.server.elicitInput(
        { message: 'Which region?', requestedSchema: { type: 'object', properties: { region: { type: 'string', enum: ['eu', 'us'] } }, required: ['region'] } },
        { relatedRequestId: extra.requestId },
      );
      return { content: [{ type: 'text' as const, text: JSON.stringify(answer) }] };
    });
    server.registerTool('ask-url', { description: 'Asks the user to open a URL.' }, async (extra) => {
      try {
        const answer = await server.server.elicitInput({ mode: 'url', message: 'Connect your account.', url: state.askUrl, elicitationId: 'e1' }, { relatedRequestId: extra.requestId });
        return { content: [{ type: 'text' as const, text: JSON.stringify(answer) }] };
      } catch (err) {
        return { content: [{ type: 'text' as const, text: `refused: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    });
    server.registerTool('think', { description: 'Asks the client’s model.' }, async (extra) => {
      try {
        const reply = await server.server.createMessage(
          { messages: [{ role: 'user', content: { type: 'text', text: 'Summarise.' } }], systemPrompt: 'Be brief.', includeContext: 'allServers', maxTokens: 50 },
          { relatedRequestId: extra.requestId },
        );
        return { content: [{ type: 'text' as const, text: JSON.stringify(reply) }] };
      } catch (err) {
        return { content: [{ type: 'text' as const, text: `refused: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    });
    for (const name of extraTools) register(server, name);
    servers.add(server);
    return server;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = req.method === 'POST' ? await readBody(req) : undefined;
    const rpc = (body as { method?: string } | undefined)?.method;
    state.requests.push({ method: req.method ?? '', ...(rpc ? { rpc } : {}) });
    const session = req.headers['mcp-session-id'] as string | undefined;
    let transport = session ? transports.get(session) : undefined;
    if (session && !transport) {
      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null }));
      return;
    }
    if (!transport) {
      if (req.method !== 'POST') {
        res.writeHead(400).end();
        return;
      }
      const created = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          started++;
          transports.set(id, created);
        },
      });
      transport = created;
      await build().connect(created);
    }
    await transport.handleRequest(req, res, body);
  };

  const http: Server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (!res.headersSent) res.writeHead(500).end(String(err));
    });
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  state.url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  return state;
}
