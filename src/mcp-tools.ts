/**
 * A2A carried over MCP tools. Some agents are reachable only as a remote MCP
 * server whose tools implement the A2A methods (for example a Forge app that
 * exposes them as `rovo:mcp` tools). This client speaks MCP (Streamable HTTP,
 * tools only) and maps the bridge's A2A calls onto those tools:
 *
 *   SendMessage          -> <send tool>({ message, contextId?, taskId? }) -> { task } or { message }
 *   GetTask              -> <get tool>({ taskId })                        -> Task
 *   CancelTask           -> <cancel tool>({ taskId })                     -> Task
 *   GetExtendedAgentCard -> <card tool>({})                               -> AgentCard
 *
 * A tool returns its A2A object as JSON text (or `structuredContent`); errors
 * come back as `{ "error": { "code": "TASK_NOT_FOUND", "message": ... } }`.
 * Polling only: there is no stream to follow and no MCP task to wait on.
 * Without configured tool names, the client finds them when its first session
 * starts: the one set of default-stem tools the server offers.
 */
import { randomUUID } from 'node:crypto';
import {
  CallToolResultSchema,
  InitializeResultSchema,
  LATEST_PROTOCOL_VERSION,
  ListToolsResultSchema,
  SUPPORTED_PROTOCOL_VERSIONS,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import {
  JsonRpcError,
  normaliseSendResult,
  payloadLine,
  unwrapTask,
  type AgentClient,
  type AskResult,
  type NormalisedTask,
  type OutgoingMessage,
  type Routing,
  type SendResult,
  type TokenProvider,
} from './a2a.ts';
import type { Endpoint } from './card.ts';
import { assertSecureUrl, errorMessage, HttpError, MAX_RESPONSE_BYTES, parseJson, readTextLimited, type FetchFn } from './http.ts';
import { log } from './log.ts';
import { APP_NAME, VERSION } from './meta.ts';
import { DEFAULT_RETRY, withRetries, type RetryPolicy } from './retry.ts';
import { sseData } from './sse.ts';
import { oneLine } from './text.ts';
import { currentTrace, traceparent } from './trace.ts';

// ---------------------------------------------------------------- Tool names

export const A2A_METHODS = ['SendMessage', 'GetTask', 'CancelTask', 'GetExtendedAgentCard'] as const;
export type A2AMethod = (typeof A2A_METHODS)[number];
export type ToolMap = Record<A2AMethod, string>;

/** Default tool names, between the profile's prefix and suffix: `<prefix>send-message<suffix>`. */
export const DEFAULT_TOOL_STEMS: ToolMap = {
  SendMessage: 'send-message',
  GetTask: 'get-task',
  CancelTask: 'cancel-task',
  GetExtendedAgentCard: 'describe',
};

/** MCP tool names: 1–128 of letters, digits, `_`, `-` and `.`. */
export const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

/**
 * The tool sets an MCP server offers under the default stems: each prefix and
 * suffix for which all four tools exist (`<prefix>send-message<suffix>`, ...).
 */
export function findToolBindings(names: Iterable<string>): ToolMap[] {
  // Only valid names (at most 128 characters) are scanned: a hostile server's long names would
  // otherwise cost time quadratic in their length.
  const offered = new Set([...names].filter((n) => TOOL_NAME.test(n)));
  const found = new Map<string, ToolMap>();
  const stem = DEFAULT_TOOL_STEMS.SendMessage;
  for (const name of offered) {
    for (let at = name.indexOf(stem); at !== -1; at = name.indexOf(stem, at + 1)) {
      const prefix = name.slice(0, at);
      const suffix = name.slice(at + stem.length);
      const map = Object.fromEntries(A2A_METHODS.map((m) => [m, `${prefix}${DEFAULT_TOOL_STEMS[m]}${suffix}`])) as ToolMap;
      if (A2A_METHODS.every((m) => offered.has(map[m]))) found.set(map.SendMessage, map);
    }
  }
  return [...found.values()];
}

/** The tool for each A2A method: an explicit name, else prefix + default stem + suffix. */
export function toolNames(prefix = '', suffix = '', overrides: Partial<ToolMap> = {}): ToolMap {
  const names = {} as ToolMap;
  for (const method of A2A_METHODS) {
    const name = overrides[method] ?? `${prefix}${DEFAULT_TOOL_STEMS[method]}${suffix}`;
    if (!TOOL_NAME.test(name)) throw new Error(`Tool name for ${method} is not a valid MCP tool name: ${name}`);
    names[method] = name;
  }
  return names;
}

// ---------------------------------------------------------------- Tool results

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A2A error names (proto/REST `reason`s) and their JSON-RPC codes, so callers can tell them apart. */
const A2A_ERROR_CODES: Record<string, number> = {
  TASK_NOT_FOUND: -32001,
  TASK_NOT_CANCELABLE: -32002,
  PUSH_NOTIFICATION_NOT_SUPPORTED: -32003,
  UNSUPPORTED_OPERATION: -32004,
  CONTENT_TYPE_NOT_SUPPORTED: -32005,
  INVALID_AGENT_RESPONSE: -32006,
  EXTENDED_AGENT_CARD_NOT_CONFIGURED: -32007,
  EXTENSION_SUPPORT_REQUIRED: -32008,
  VERSION_NOT_SUPPORTED: -32009,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
};
/** For agent-specific reasons the spec does not name (e.g. `TASK_ENDED`). */
const UNKNOWN_REASON_CODE = -32603;

/** `TaskNotFoundError` or `taskNotFound` -> `TASK_NOT_FOUND`; `TASK_NOT_FOUND` stays as it is. */
export function errorReason(code: string): string {
  return code
    .replace(/Error$/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toUpperCase();
}

/** An A2A error an agent returned from a tool; `code` is the matching JSON-RPC code. */
export class A2AToolError extends JsonRpcError {
  readonly reason: string;

  constructor(reason: string, code: number, message: string) {
    super(code, message);
    this.name = 'A2AToolError';
    this.reason = reason;
    this.message = `A2A error ${oneLine(reason, 60)}: ${oneLine(message, 300)}`;
  }
}

function a2aToolError(error: Json): A2AToolError {
  const message = typeof error['message'] === 'string' ? error['message'] : 'Unknown error';
  if (typeof error['code'] === 'number') {
    const known = Object.entries(A2A_ERROR_CODES).find(([, code]) => code === error['code'])?.[0];
    return new A2AToolError(known ?? String(error['code']), error['code'], message);
  }
  const reason = errorReason(String(error['code']));
  return new A2AToolError(reason, A2A_ERROR_CODES[reason] ?? UNKNOWN_REASON_CODE, message);
}

/** The tool itself failed (MCP `isError`): the text is the server's or agent's explanation. */
export class McpToolError extends Error {
  readonly tool: string;

  constructor(tool: string, text: string) {
    super(`The ${oneLine(tool, 128)} tool failed${text ? `: ${oneLine(text, 300)}` : ''}`);
    this.name = 'McpToolError';
    this.tool = tool;
  }
}

/**
 * MCP-level JSON-RPC errors (unknown tool, invalid arguments, ...). Not a
 * `JsonRpcError`: MCP and A2A reuse the same codes for different things
 * (-32001 is a request timeout in MCP but TaskNotFound in A2A).
 */
export class McpProtocolError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(`MCP error ${code}: ${oneLine(message, 300)}`);
    this.name = 'McpProtocolError';
    this.code = code;
    this.data = data;
  }
}

/** How many `{"content": "<JSON>"}` layers are unwrapped. */
const MAX_WRAPPING = 2;

/**
 * A gateway may wrap a tool's return value as `{"content": "<the value as a
 * JSON string>"}` (Atlassian's Forge MCP gateway does), so the text content is
 * JSON whose only field holds more JSON. An object with exactly that one string
 * field is unwrapped; no A2A object has that shape.
 */
export function unwrapContent(value: unknown, tool: string): unknown {
  let current = value;
  for (let i = 0; i < MAX_WRAPPING; i++) {
    if (!isObject(current) || typeof current['content'] !== 'string' || Object.keys(current).length !== 1) return current;
    current = parseToolJson(current['content'], tool);
  }
  return current;
}

function parseToolJson(text: string, tool: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`The ${oneLine(tool, 128)} tool returned text, not an A2A object: ${oneLine(text, 200)}`);
  }
}

/**
 * The A2A object a tool returned: `structuredContent`, else the text content
 * parsed as JSON, unwrapped from a gateway's `{"content": ...}`. Throws for
 * tool failures and for A2A errors (`{"error": {"code", "message"}}`).
 */
export function toolPayload(result: CallToolResult, tool: string): Json {
  const text = result.content
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
    .map((c) => c.text)
    .join('');
  if (result.isError) throw new McpToolError(tool, text);
  const raw = result.structuredContent ?? (text ? parseToolJson(text, tool) : undefined);
  const value = unwrapContent(raw, tool);
  if (isObject(value) && isObject(value['error']) && ['string', 'number'].includes(typeof value['error']['code'])) {
    throw a2aToolError(value['error']);
  }
  if (!isObject(value)) throw new Error(`The ${oneLine(tool, 128)} tool did not return an A2A object`);
  return value;
}

/**
 * Finding the agent failed: no A2A tools at the MCP server (or no MCP server
 * there), after whatever was tried before. Not cached: the next call tries again.
 */
export class DiscoveryError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'DiscoveryError';
  }
}

// ---------------------------------------------------------------- MCP over Streamable HTTP

/**
 * A plain-mode tool result read at most: up to 8 MiB of images, audio and files (base64), 1 MiB of
 * structured content and the text. Other responses are read up to MAX_RESPONSE_BYTES.
 */
export const MAX_TOOL_RESULT_BYTES = 16 * 1024 * 1024;
/** Bounds on one SSE response, so a misbehaving server cannot exhaust memory. */
const sseLimits = (maxBytes: number): { maxEventBytes: number; maxTotalBytes: number } => ({ maxEventBytes: maxBytes, maxTotalBytes: 2 * maxBytes });
/** Pages of tools/list read at most. */
const MAX_TOOL_PAGES = 20;
/** Names of other tools kept for the "no such tool" error message. */
const MAX_OTHER_TOOLS = 30;
/** Tool names read at most while looking for the A2A tools. */
const MAX_DISCOVERED_TOOLS = 2_000;
/** A session id must be visible ASCII (MCP Streamable HTTP). */
const SESSION_ID = /^[\x21-\x7e]{1,512}$/;

interface Session {
  id?: string;
  protocolVersion: string;
  /** The configured tools the server offers. */
  tools: Set<string>;
  /** Top-level properties the send tool's input schema declares. */
  sendArgs: Set<string>;
  /** A few of the server's other tools, for error messages. */
  others: string[];
}

/** The server dropped our session (HTTP 404 with a session id): start a new one. */
class SessionExpired extends Error {
  constructor(url: string) {
    super(`The MCP server at ${url} ended the session`);
    this.name = 'SessionExpired';
  }
}

/** Rejects with a `TimeoutError` (like `AbortSignal.timeout`) if `promise` takes longer than `ms`. */
function within<T>(promise: Promise<T>, ms: number | undefined, what: string): Promise<T> {
  if (ms === undefined) return promise;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DOMException(`${what} took longer than ${ms} ms`, 'TimeoutError')), Math.max(0, ms));
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

interface RequestOptions {
  idempotent: boolean;
  /** The response read at most; default MAX_RESPONSE_BYTES. */
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface JsonRpcMessage {
  id?: unknown;
  method?: unknown;
  result?: unknown;
  error?: { code?: unknown; message?: unknown; data?: unknown };
}

export interface McpToolsClientOptions {
  fetchFn?: FetchFn;
  requestTimeoutMs?: number;
  /** Static headers for agents authenticated by API key (only used without a TokenProvider). */
  headers?: Record<string, string>;
  /** Name used in log messages. */
  label?: string;
  retry?: Partial<RetryPolicy>;
  /** Log each tool call (tool, endpoint, arguments), never credentials. */
  logPayloads?: boolean;
  /** Plain MCP mode: the server's own tools are listed and called; no A2A tools are looked for. */
  plain?: boolean;
  /** When the tools are discovered: what was tried before, for the error if they are not found. */
  discoveryContext?: string;
}

/** Errors from the TokenProvider (sign-in, binding checks), passed on as they are, never as discovery failures. */
const authErrors = new WeakSet<object>();
const markAuth = (err: unknown): unknown => {
  if (typeof err === 'object' && err !== null) authErrors.add(err);
  return err;
};

export class McpToolsClient implements AgentClient {
  readonly endpoint: Endpoint;
  #tools: ToolMap | undefined;
  readonly #discoveryContext: string;
  readonly #auth: TokenProvider | undefined;
  readonly #headers: Record<string, string>;
  readonly #fetch: FetchFn;
  readonly #timeoutMs: number;
  readonly #label: string;
  readonly #retry: RetryPolicy;
  readonly #logPayloads: boolean;
  readonly #plain: boolean;
  readonly #warned = new Set<string>();
  #session: Promise<Session> | undefined;
  #nextId = 1;

  /**
   * `endpoint.url` is the MCP server; `endpoint.version` the A2A version of the
   * objects its tools return. Without `tools`, they are found when the first
   * session starts: the one set of default-stem tools the server offers.
   */
  constructor(endpoint: Endpoint, tools: ToolMap | undefined, auth: TokenProvider | undefined, opts: McpToolsClientOptions = {}) {
    // Credentials are only ever sent to this URL.
    assertSecureUrl(endpoint.url, 'MCP server');
    this.endpoint = endpoint;
    this.#tools = tools;
    this.#discoveryContext = opts.discoveryContext ?? '';
    this.#auth = auth;
    this.#headers = auth ? {} : { ...opts.headers };
    this.#fetch = opts.fetchFn ?? fetch;
    this.#timeoutMs = opts.requestTimeoutMs ?? 120_000;
    this.#label = opts.label ?? endpoint.url;
    this.#retry = { ...DEFAULT_RETRY, ...opts.retry };
    this.#logPayloads = opts.logPayloads ?? false;
    this.#plain = opts.plain ?? false;
  }

  /** Plain MCP mode: the server's tools, read page by page within the bounds. */
  async listTools(): Promise<Tool[]> {
    return this.#inSession(async (session) => {
      const tools: Tool[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_TOOL_PAGES; page++) {
        const list = ListToolsResultSchema.safeParse(await this.#rpc(session, 'tools/list', cursor ? { cursor } : {}, { idempotent: true }));
        if (!list.success) throw new Error(`Malformed tools/list result from ${this.endpoint.url}`);
        for (const tool of list.data.tools) if (tools.length < MAX_DISCOVERED_TOOLS) tools.push(tool);
        cursor = list.data.nextCursor;
        if (!cursor) break;
      }
      return tools;
    });
  }

  /**
   * Plain MCP mode: calls one tool and returns its result as the server sent it.
   * Not idempotent: it is re-sent only when the server did not process it.
   */
  async callTool(name: string, args: Json, { signal }: { signal?: AbortSignal } = {}): Promise<CallToolResult> {
    if (!TOOL_NAME.test(name)) throw new Error(`Not a valid MCP tool name: ${oneLine(name, 130)}`);
    return this.#inSession(async (session) => {
      if (this.#logPayloads) log(payloadLine(this.#label, `tools/call ${name}`, { url: this.endpoint.url, params: args, headers: {} }));
      const raw = await this.#rpc(session, 'tools/call', { name, arguments: args }, { idempotent: false, maxBytes: MAX_TOOL_RESULT_BYTES, ...(signal ? { signal } : {}) });
      const parsed = CallToolResultSchema.safeParse(raw);
      if (!parsed.success) throw new Error(`Malformed tools/call result from ${this.endpoint.url}`);
      return parsed.data;
    });
  }

  /** Runs `fn` in the current MCP session, starting a new one once if the server dropped ours. */
  async #inSession<T>(fn: (session: Session) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const current = this.#currentSession();
      try {
        return await fn(await current);
      } catch (err) {
        if (!(err instanceof SessionExpired) || attempt > 0) throw err;
        if (this.#session === current) this.#session = undefined;
        log(`${this.#label}: the MCP server ended the session; starting a new one`);
      }
    }
  }

  /** The tool for each A2A method; undefined until discovered. */
  get tools(): ToolMap | undefined {
    return this.#tools;
  }

  async sendMessage(msg: OutgoingMessage, routing: Routing = {}): Promise<SendResult> {
    if (msg.data) throw new Error('Typed (data part) input cannot be sent over MCP tools; send text instead');
    this.#ignoreRouting(routing);
    // One id for every attempt, so an agent that deduplicates by messageId sees a re-sent message once.
    const messageId = randomUUID();
    const args = (session: Session): Json => {
      const args: Json = {
        message: msg.text,
        ...(msg.contextId ? { contextId: msg.contextId } : {}),
        ...(msg.taskId ? { taskId: msg.taskId } : {}),
      };
      // Tools often refuse unknown arguments, so optional ones go only where the tool declares them.
      if (session.sendArgs.has('messageId')) args['messageId'] = messageId;
      if (msg.metadata && Object.keys(msg.metadata).length) {
        if (session.sendArgs.has('metadata')) args['metadata'] = msg.metadata;
        else this.#warnOnce('metadata', `${this.#label}: the ${this.#tools!.SendMessage} tool takes no metadata, so message metadata is not sent`);
      }
      return args;
    };
    // A send is repeated only on 429 (like A2A's SendMessage) or when the server says it dropped the session.
    return normaliseSendResult(await this.#callTool('SendMessage', args, { idempotent: false }));
  }

  streamMessage(): Promise<AskResult> {
    return Promise.reject(new Error('Streaming is not available over MCP tools'));
  }

  async getTask(id: string, routing: Routing = {}, { timeoutMs }: { timeoutMs?: number } = {}): Promise<NormalisedTask> {
    this.#ignoreRouting(routing);
    return unwrapTask(await this.#callTool('GetTask', { taskId: id }, { idempotent: true, ...(timeoutMs !== undefined ? { timeoutMs } : {}) }));
  }

  async cancelTask(id: string, routing: Routing = {}): Promise<NormalisedTask> {
    this.#ignoreRouting(routing);
    return unwrapTask(await this.#callTool('CancelTask', { taskId: id }, { idempotent: true }));
  }

  async getExtendedCard(): Promise<unknown> {
    return this.#callTool('GetExtendedAgentCard', {}, { idempotent: true });
  }

  /**
   * Calls the tool for `method`, starting a new MCP session once if the server
   * dropped ours. `timeoutMs` bounds the whole call, session setup included.
   */
  async #callTool(method: A2AMethod, argsFor: Json | ((session: Session) => Json), { idempotent, timeoutMs }: { idempotent: boolean; timeoutMs?: number }): Promise<Json> {
    const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
    const remaining = (): number | undefined => (deadline === undefined ? undefined : Math.max(1, deadline - Date.now()));
    for (let attempt = 0; ; attempt++) {
      const current = this.#currentSession();
      try {
        const session = await within(current, remaining(), 'Starting the MCP session');
        // A session only starts once the tools are known.
        const name = this.#tools![method];
        if (!session.tools.has(name)) {
          const offered = [...session.tools, ...session.others].join(', ');
          throw new McpProtocolError(-32601, `The MCP server has no tool ${name} (for A2A ${method}). Its tools: ${offered || 'none'}`);
        }
        const args = typeof argsFor === 'function' ? argsFor(session) : argsFor;
        if (this.#logPayloads) {
          log(payloadLine(this.#label, `tools/call ${name}`, { url: this.endpoint.url, params: args, headers: {} }));
        }
        const left = remaining();
        const raw = await this.#rpc(session, 'tools/call', { name, arguments: args }, { idempotent, ...(left !== undefined ? { timeoutMs: left } : {}) });
        const parsed = CallToolResultSchema.safeParse(raw);
        if (!parsed.success) throw new Error(`Malformed tools/call result from ${this.endpoint.url}`);
        return toolPayload(parsed.data, name);
      } catch (err) {
        if (!(err instanceof SessionExpired) || attempt > 0) throw err;
        if (this.#session === current) this.#session = undefined;
        log(`${this.#label}: the MCP server ended the session; starting a new one`);
      }
    }
  }

  /** The current MCP session, initialised on first use (and again after a failed attempt). */
  #currentSession(): Promise<Session> {
    if (!this.#session) {
      const starting = this.#tools || this.#plain ? this.#initialize() : this.#discover();
      this.#session = starting;
      starting.catch(() => {
        if (this.#session === starting) this.#session = undefined;
      });
    }
    return this.#session;
  }

  async #initialize(): Promise<Session> {
    // One deadline for the whole setup, however many requests it takes.
    const signal = AbortSignal.timeout(this.#timeoutMs);
    const pending: Session = { protocolVersion: LATEST_PROTOCOL_VERSION, tools: new Set(), sendArgs: new Set(), others: [] };
    const { result, sessionId } = await this.#exchange(
      pending,
      'initialize',
      { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: APP_NAME, version: VERSION } },
      { idempotent: true, signal },
    );
    const init = InitializeResultSchema.safeParse(result);
    if (!init.success) throw new Error(`Malformed initialize result from ${this.endpoint.url}`);
    if (!SUPPORTED_PROTOCOL_VERSIONS.includes(init.data.protocolVersion)) {
      throw new Error(`The MCP server at ${this.endpoint.url} speaks MCP ${oneLine(init.data.protocolVersion, 40)}, which this bridge does not`);
    }
    if (!init.data.capabilities.tools) throw new Error(`The MCP server at ${this.endpoint.url} offers no tools`);
    const session: Session = { protocolVersion: init.data.protocolVersion, tools: new Set(), sendArgs: new Set(), others: [] };
    if (sessionId) {
      if (!SESSION_ID.test(sessionId)) throw new Error(`The MCP server at ${this.endpoint.url} sent an invalid session id`);
      session.id = sessionId;
    }
    await this.#notify(session, 'notifications/initialized', signal);
    // Plain MCP mode lists the tools itself (listTools), and needs no A2A tools.
    if (this.#plain) return session;

    // Without known tools every name is read (to find them); otherwise only what the bridge
    // uses is kept, and listing stops once every configured tool is found.
    const discovering = !this.#tools;
    const wanted = new Set(Object.values(this.#tools ?? {}));
    const offered = new Map<string, string[]>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES && (discovering || session.tools.size < wanted.size); page++) {
      const list = ListToolsResultSchema.safeParse(await this.#rpc(session, 'tools/list', cursor ? { cursor } : {}, { idempotent: true, signal }));
      if (!list.success) throw new Error(`Malformed tools/list result from ${this.endpoint.url}`);
      for (const tool of list.data.tools) {
        const args = Object.keys(tool.inputSchema.properties ?? {});
        if (discovering) {
          if (offered.size < MAX_DISCOVERED_TOOLS && TOOL_NAME.test(tool.name)) offered.set(tool.name, args);
        } else if (wanted.has(tool.name)) {
          session.tools.add(tool.name);
          if (tool.name === this.#tools!.SendMessage) session.sendArgs = new Set(args);
        } else if (session.others.length < MAX_OTHER_TOOLS) {
          session.others.push(oneLine(tool.name, 128));
        }
      }
      cursor = list.data.nextCursor;
      if (!cursor) break;
    }
    if (discovering) {
      const found = findToolBindings(offered.keys());
      if (found.length !== 1) {
        const sets = found.map((t) => t.SendMessage).join(', ');
        throw new DiscoveryError(
          found.length
            ? `it offers several sets of A2A tools (${oneLine(sets, 300)}); name one with mcpTools (url, toolPrefix and toolSuffix) instead of url`
            : `it offers no A2A tools (send-message, get-task, cancel-task and describe with one shared prefix and suffix)`,
        );
      }
      this.#tools = found[0]!;
      for (const name of Object.values(this.#tools)) session.tools.add(name);
      session.sendArgs = new Set(offered.get(this.#tools.SendMessage));
      log(`${this.#label}: found the A2A tools ${Object.values(this.#tools).join(', ')}`);
      return session;
    }
    const tools = this.#tools!;
    const missing = A2A_METHODS.filter((m) => !session.tools.has(tools[m]));
    if (missing.length) log(`${this.#label}: the MCP server has no tool for ${missing.map((m) => `${m} (${tools[m]})`).join(', ')}`);
    return session;
  }

  /**
   * The first session of a client without known tools: finds them, or explains
   * what was tried. Sign-in problems and timeouts are passed on unchanged.
   */
  async #discover(): Promise<Session> {
    try {
      return await this.#initialize();
    } catch (err) {
      if (authErrors.has(err as object) || (err instanceof HttpError && (err.status === 401 || err.status === 403))) throw err;
      if (err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError')) throw err;
      const reason = err instanceof DiscoveryError ? err.message : `it is not an MCP server with A2A tools (${errorMessage(err)})`;
      throw new DiscoveryError(`${this.#label}: no A2A agent found. ${this.#discoveryContext}At ${this.endpoint.url}, ${reason}.`, { cause: err });
    }
  }

  /** One JSON-RPC request; returns its `result`. */
  async #rpc(session: Session, method: string, params: Json, opts: RequestOptions): Promise<unknown> {
    return (await this.#exchange(session, method, params, opts)).result;
  }

  /** `signal` (a shared deadline) or else `timeoutMs` bounds the request, never beyond the client's request timeout. */
  async #exchange(session: Session, method: string, params: Json, { idempotent, timeoutMs, signal: shared, maxBytes = MAX_RESPONSE_BYTES }: RequestOptions): Promise<{ result: unknown; sessionId?: string }> {
    const id = this.#nextId++;
    const own = AbortSignal.timeout(Math.min(this.#timeoutMs, timeoutMs ?? Infinity));
    const signal = shared ? AbortSignal.any([shared, own]) : own;
    const res = await this.#post(session, { jsonrpc: '2.0', id, method, params }, signal, idempotent, method);
    const sessionId = res.headers.get('mcp-session-id') ?? undefined;
    if (res.status === 404 && session.id) {
      await res.body?.cancel();
      throw new SessionExpired(this.endpoint.url);
    }
    const response = await this.#readResponse(res, id, maxBytes);
    if (response.error) {
      const { code, message, data } = response.error;
      throw new McpProtocolError(typeof code === 'number' ? code : -32603, typeof message === 'string' ? message : 'Unknown error', data);
    }
    if (!('result' in response)) throw new Error(`Malformed JSON-RPC response from ${this.endpoint.url}`);
    return { result: response.result, ...(sessionId ? { sessionId } : {}) };
  }

  async #notify(session: Session, method: string, signal: AbortSignal): Promise<void> {
    const res = await this.#post(session, { jsonrpc: '2.0', method }, signal, true, method);
    const text = await readTextLimited(res);
    if (!res.ok) throw new HttpError(this.endpoint.url, res.status, text);
  }

  /** Reads the response to request `id`: one JSON body, or the SSE event that carries it. */
  async #readResponse(res: Response, id: number, maxBytes: number): Promise<JsonRpcMessage> {
    const matching = (body: unknown): JsonRpcMessage | undefined => {
      const messages = Array.isArray(body) ? body : [body];
      return messages.find((m): m is JsonRpcMessage => isObject(m) && m['id'] === id && ('result' in m || 'error' in m));
    };
    if (res.ok && res.body && res.headers.get('content-type')?.includes('text/event-stream')) {
      for await (const data of sseData(res.body, sseLimits(maxBytes))) {
        let body: unknown;
        try {
          body = JSON.parse(data);
        } catch {
          continue;
        }
        // Server notifications and requests (logging, progress) are not needed for tools-only polling.
        const found = matching(body);
        if (found) return found;
      }
      throw new Error(`The MCP server at ${this.endpoint.url} closed the stream without answering`);
    }
    const text = await readTextLimited(res, maxBytes);
    let body: unknown;
    try {
      body = text ? parseJson<unknown>(text, this.endpoint.url) : undefined;
    } catch (err) {
      if (!res.ok) throw new HttpError(this.endpoint.url, res.status, text);
      throw err;
    }
    const found = matching(body);
    if (found?.error) return found;
    if (!res.ok) throw new HttpError(this.endpoint.url, res.status, text);
    if (!found) throw new Error(`Malformed JSON-RPC response from ${this.endpoint.url}`);
    return found;
  }

  /** POSTs one message; with OAuth, on 401 renews the token and retries once. */
  async #post(session: Session, body: Json, signal: AbortSignal, idempotent: boolean, what: string): Promise<Response> {
    const post = (credentials: Record<string, string>): Promise<Response> =>
      withRetries(() => this.#send(session, body, signal, credentials), { idempotent, signal, label: `${this.#label} ${what}`, policy: this.#retry });
    if (!this.#auth) return post(this.#headers);
    const auth = this.#auth;
    const token = await auth.accessToken().catch((err: unknown) => Promise.reject(markAuth(err)));
    const res = await post({ authorization: `Bearer ${token}` });
    if (res.status !== 401) return res;
    await res.body?.cancel();
    const renewed = (await auth.renew(token).catch((err: unknown) => Promise.reject(markAuth(err)))).accessToken;
    return post({ authorization: `Bearer ${renewed}` });
  }

  #send(session: Session, body: Json, signal: AbortSignal, credentials: Record<string, string>): Promise<Response> {
    const trace = currentTrace();
    const initializing = body['method'] === 'initialize';
    return this.#fetch(this.endpoint.url, {
      method: 'POST',
      headers: {
        ...(trace ? { traceparent: traceparent(trace) } : {}),
        ...credentials,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(initializing ? {} : { 'mcp-protocol-version': session.protocolVersion }),
        ...(session.id ? { 'mcp-session-id': session.id } : {}),
      },
      body: JSON.stringify(body),
      // A redirect must never carry the bearer token or replay the request elsewhere.
      redirect: 'error',
      signal,
    });
  }

  /** Tenants and extensions travel in A2A request fields and headers, which tool calls do not have. */
  #ignoreRouting(routing: Routing): void {
    if (routing.tenant || routing.url || routing.extensions?.length) {
      this.#warnOnce('routing', `${this.#label}: tenant and extension routing cannot be carried over MCP tools, so it is not sent`);
    }
  }

  #warnOnce(key: string, message: string): void {
    if (this.#warned.has(key)) return;
    this.#warned.add(key);
    log(message);
  }
}
