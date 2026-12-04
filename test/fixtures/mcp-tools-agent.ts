/**
 * A local MCP server (built on the official MCP SDK) whose tools implement the
 * A2A methods, like a Forge app that exposes them as `rovo:mcp` tools:
 *
 *   <prefix>send-message<suffix>({ message, contextId?, taskId? }) -> { task }
 *   <prefix>get-task<suffix>({ taskId })                           -> Task
 *   <prefix>cancel-task<suffix>({ taskId })                        -> Task
 *   <prefix>describe<suffix>()                                     -> AgentCard
 *
 * Errors come back as `{ error: { code, message } }`. With `wrap` (the
 * default), every result is wrapped as `{"content": "<JSON>"}` the way
 * Atlassian's gateway wraps a Forge action's return value.
 *
 * The test agent comments on a work item: a message naming a key (`ABC-1`)
 * is submitted and completes after two polls (submitted -> working ->
 * completed); a message without one asks which item (input-required), and
 * an answer on the same task resumes it.
 */
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

export const TOOL_PREFIX = 'demo-';
export const TOOL_SUFFIX = '_test';
export const QUESTION = 'Which work item should I comment on?';
const KEY = /\b[A-Z][A-Z0-9]+-\d+\b/;

type State = 'TASK_STATE_SUBMITTED' | 'TASK_STATE_WORKING' | 'TASK_STATE_INPUT_REQUIRED' | 'TASK_STATE_COMPLETED' | 'TASK_STATE_CANCELED';
const TERMINAL = new Set<State>(['TASK_STATE_COMPLETED', 'TASK_STATE_CANCELED']);

interface Task {
  id: string;
  contextId: string;
  state: State;
  key?: string;
  question?: string;
  history: Array<{ role: string; text: string }>;
}

export interface McpToolsAgentOptions {
  /** Wrap results as `{"content": "<JSON>"}` (default true). */
  wrap?: boolean;
  /** Answer with JSON bodies instead of SSE streams. */
  json?: boolean;
  /** Bearer token every request must carry; none = no authentication. */
  token?: string;
  /** Declare a `metadata` argument on the send tool. */
  acceptsMetadata?: boolean;
  /** The card tool fails (MCP `isError`). */
  failingCard?: boolean;
  /** Fields added to the card the card tool returns (e.g. capabilities with extensions, interfaces). */
  cardExtras?: (url: string) => Record<string, unknown>;
  /**
   * Also offer plain tools of its own (for plain MCP mode): `echo` (text and an
   * image), `stats` (structured content only), `fail` (isError), and on a path
   * containing `south` also `south-only`, and `echo` with another description.
   */
  plainTools?: boolean;
}

export interface McpToolsAgent {
  url: string;
  /** Tool calls in order: tool name and arguments. */
  calls: Array<{ tool: string; args: Record<string, unknown> }>;
  /** HTTP requests: JSON-RPC method, session id and authorization header. */
  requests: Array<{ method: string; session: string | undefined; authorization: string | undefined }>;
  /** Number of MCP sessions started. */
  sessions(): number;
  /** Forgets every session, as a restarted server would. */
  dropSessions(): void;
  /** Accepts a new bearer token from now on (the old one gets 401). */
  rotateToken(token: string): void;
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  let text = '';
  for await (const chunk of req) text += String(chunk);
  return text ? JSON.parse(text) : undefined;
}

export async function startMcpToolsAgent(opts: McpToolsAgentOptions = {}): Promise<McpToolsAgent> {
  const wrap = opts.wrap ?? true;
  let token = opts.token;
  const tasks = new Map<string, Task>();
  const calls: McpToolsAgent['calls'] = [];
  const requests: McpToolsAgent['requests'] = [];
  const transports = new Map<string, StreamableHTTPServerTransport>();
  let started = 0;

  const toTask = (t: Task) => ({
    id: t.id,
    contextId: t.contextId,
    status: {
      state: t.state,
      timestamp: new Date().toISOString(),
      ...(t.state === 'TASK_STATE_INPUT_REQUIRED' ? { message: { messageId: randomUUID(), role: 'ROLE_AGENT', parts: [{ text: t.question }] } } : {}),
      ...(t.state === 'TASK_STATE_CANCELED' ? { message: { messageId: randomUUID(), role: 'ROLE_AGENT', parts: [{ text: 'Canceled.' }] } } : {}),
    },
    ...(t.state === 'TASK_STATE_COMPLETED' ? { artifacts: [{ artifactId: 'result', parts: [{ text: `comment 10001 added to work item ${t.key}` }] }] } : {}),
    history: t.history.map((m) => ({ messageId: randomUUID(), role: m.role === 'user' ? 'ROLE_USER' : 'ROLE_AGENT', parts: [{ text: m.text }] })),
  });
  const reply = (value: unknown) => {
    const json = JSON.stringify(value);
    return { content: [{ type: 'text' as const, text: wrap ? JSON.stringify({ content: json }) : json }] };
  };
  const error = (code: string, message: string) => reply({ error: { code, message } });
  const record = (tool: string, args: Record<string, unknown>) => calls.push({ tool, args });

  const card = {
    name: 'Demo work item agent',
    description: 'Comments on the work item named in the message.',
    version: '1.0.0',
    capabilities: { streaming: false },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [{ id: 'comment', name: 'Comment', description: 'Adds a comment to a work item.', tags: ['jira'] }],
  };

  const name = (stem: string) => `${TOOL_PREFIX}${stem}${TOOL_SUFFIX}`;
  const buildServer = (path: string): McpServer => {
    const server = new McpServer({ name: 'mcp-tools-agent', version: '1.0.0' });
    if (opts.plainTools) {
      const south = path.includes('south');
      server.registerTool(
        'echo',
        { description: south ? 'Echoes the text (south edition).' : 'Echoes the text.', inputSchema: { text: z.string() }, annotations: { readOnlyHint: true } },
        async (args) => {
          record('echo', { ...args, path });
          return {
            content: [
              { type: 'text' as const, text: `echo: ${args.text}` },
              { type: 'image' as const, data: 'iVBORw0KGgo=', mimeType: 'image/png' },
            ],
          };
        },
      );
      server.registerTool('stats', { description: 'Counts things.', outputSchema: { count: z.number() } }, async () => {
        record('stats', { path });
        return { content: [], structuredContent: { count: 42 } };
      });
      server.registerTool('fail', { description: 'Always fails.' }, async () => {
        record('fail', { path });
        return { content: [{ type: 'text' as const, text: 'it broke' }], isError: true };
      });
      if (south) {
        server.registerTool('south-only', { description: 'Only in the south.' }, async () => {
          record('south-only', { path });
          return { content: [{ type: 'text' as const, text: `south at ${path}` }] };
        });
      }
    }
    server.registerTool(
      name('send-message'),
      {
        description: 'A2A SendMessage',
        inputSchema: {
          message: z.string(),
          contextId: z.string().optional(),
          taskId: z.string().optional(),
          ...(opts.acceptsMetadata ? { metadata: z.record(z.string(), z.unknown()).optional() } : {}),
        },
      },
      async (args) => {
        record(name('send-message'), args);
        const { message, contextId, taskId } = args;
        if (taskId) {
          const task = tasks.get(taskId);
          if (!task) return error('TASK_NOT_FOUND', `No task ${taskId}`);
          if (TERMINAL.has(task.state)) return error('TASK_ENDED', `Task ${taskId} has ended`);
          task.history.push({ role: 'user', text: message });
          const key = KEY.exec(message)?.[0];
          if (!key) return reply({ task: toTask(task) });
          task.key = key;
          task.state = 'TASK_STATE_SUBMITTED';
          return reply({ task: toTask(task) });
        }
        const key = KEY.exec(message)?.[0];
        const task: Task = {
          id: randomUUID(),
          contextId: contextId ?? randomUUID(),
          state: key ? 'TASK_STATE_SUBMITTED' : 'TASK_STATE_INPUT_REQUIRED',
          ...(key ? { key } : { question: QUESTION }),
          history: [{ role: 'user', text: message }],
        };
        tasks.set(task.id, task);
        return reply({ task: toTask(task) });
      },
    );
    server.registerTool(name('get-task'), { description: 'A2A GetTask', inputSchema: { taskId: z.string() } }, async (args) => {
      record(name('get-task'), args);
      const task = tasks.get(args.taskId);
      if (!task) return error('TASK_NOT_FOUND', `No task ${args.taskId}`);
      // Each poll moves a running task one step on.
      if (task.state === 'TASK_STATE_WORKING') task.state = 'TASK_STATE_COMPLETED';
      else if (task.state === 'TASK_STATE_SUBMITTED') task.state = 'TASK_STATE_WORKING';
      return reply(toTask(task));
    });
    server.registerTool(name('cancel-task'), { description: 'A2A CancelTask', inputSchema: { taskId: z.string() } }, async (args) => {
      record(name('cancel-task'), args);
      const task = tasks.get(args.taskId);
      if (!task) return error('TASK_NOT_FOUND', `No task ${args.taskId}`);
      if (TERMINAL.has(task.state)) return error('TASK_NOT_CANCELABLE', `Task ${args.taskId} has ended`);
      task.state = 'TASK_STATE_CANCELED';
      return reply(toTask(task));
    });
    server.registerTool(name('describe'), { description: 'A2A GetExtendedAgentCard' }, async () => {
      record(name('describe'), {});
      if (opts.failingCard) return { content: [{ type: 'text' as const, text: 'card unavailable' }], isError: true };
      return reply({ ...card, ...opts.cardExtras?.(url) });
    });
    // An unrelated tool the server also offers.
    server.registerTool('demo-unrelated', { description: 'Something else' }, async () => reply({ ok: true }));
    return server;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = await readBody(req);
    const session = req.headers['mcp-session-id'] as string | undefined;
    requests.push({
      method: typeof body === 'object' && body !== null && 'method' in body ? String((body as { method: unknown }).method) : req.method ?? '',
      session,
      authorization: req.headers.authorization,
    });
    if (token && req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'www-authenticate': 'Bearer', 'content-type': 'application/json' }).end('{"error":"invalid_token"}');
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    let transport = session ? transports.get(session) : undefined;
    if (session && !transport) {
      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null }));
      return;
    }
    if (!transport) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        enableJsonResponse: opts.json ?? false,
        onsessioninitialized: (id) => {
          started++;
          transports.set(id, transport!);
        },
      });
      await buildServer(new URL(req.url ?? '/', 'http://localhost').pathname).connect(transport);
    }
    await transport.handleRequest(req, res, body);
  };

  const http: Server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (!res.headersSent) res.writeHead(500).end(String(err));
    });
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp/app`;

  return {
    url,
    calls,
    requests,
    sessions: () => started,
    dropSessions: () => {
      for (const t of transports.values()) void t.close();
      transports.clear();
    },
    rotateToken: (next) => {
      token = next;
    },
    close: async () => {
      for (const t of transports.values()) await t.close();
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}
