/**
 * Plain MCP mode's client to one site: the SDK's `Client` over Streamable HTTP,
 * with the bridge's own `fetch` (see docs/design/full-mcp-forwarding.md, "The MCP
 * client to each site"). The SDK does the protocol: request ids, progress,
 * cancellation, the standing stream for notifications between calls. The fetch
 * keeps the bridge's guarantees:
 *
 * - requests go only to the site's URL, checked with `assertSecureUrl`;
 * - the bridge's sign-in adds the credentials, and on 401 renews the token and
 *   retries once (the SDK's OAuth provider is not used);
 * - redirects are never followed;
 * - only requests that are safe to repeat are retried (a tool call only on 429);
 * - response bodies and stream events are bounded;
 * - the trace context is sent as `traceparent`.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import type { JsonSchemaType, JsonSchemaValidator, jsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/types.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  CallToolResultSchema,
  CreateMessageRequestSchema,
  ElicitRequestSchema,
  ErrorCode,
  ListRootsRequestSchema,
  LoggingMessageNotificationSchema,
  McpError,
  PromptListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
  ResourceUpdatedNotificationSchema,
  ToolListChangedNotificationSchema,
  type ServerCapabilities,
  type CallToolResult,
  type ClientCapabilities,
  type CreateMessageRequest,
  type CreateMessageResult,
  type CreateMessageResultWithTools,
  type ElicitRequest,
  type ElicitResult,
  type ListRootsResult,
  type LoggingLevel,
  type LoggingMessageNotification,
  type Progress,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { payloadLine, type TokenProvider } from './a2a.ts';
import type { Endpoint } from './card.ts';
import { assertSecureUrl, HttpError, MAX_RESPONSE_BYTES, type FetchFn } from './http.ts';
import type { RestartPolicy } from './local-process.ts';
import { log } from './log.ts';
import { APP_NAME, DISPLAY_NAME, VERSION } from './meta.ts';
import type { ToolMap } from './mcp-tools.ts';
import { DEFAULT_RETRY, withRetries, type RetryPolicy } from './retry.ts';
import { oneLine } from './text.ts';
import { currentTrace, traceparent } from './trace.ts';

/**
 * A tool result read at most: up to 8 MiB of images, audio and files (base64), 1 MiB of structured
 * content and the text. Other responses are read up to MAX_RESPONSE_BYTES.
 */
export const MAX_TOOL_RESULT_BYTES = 16 * 1024 * 1024;
/** Requests whose results may carry images and files, read up to MAX_TOOL_RESULT_BYTES. */
const LARGE_RESULTS = new Set(['tools/call', 'resources/read', 'prompts/get']);
/** Pages of tools/list read at most. */
const MAX_TOOL_PAGES = 20;
/** Tools read at most. */
const MAX_TOOLS = 2_000;
/** JSON-RPC methods that are safe to send again after a network error or 502-504. */
const SAFE_METHODS = new Set([
  'initialize',
  'ping',
  'tools/list',
  'logging/setLevel',
  'resources/list',
  'resources/templates/list',
  'resources/read',
  'resources/subscribe',
  'resources/unsubscribe',
  'prompts/list',
  'prompts/get',
  'completion/complete',
]);

export interface PlainClientOptions {
  fetchFn?: FetchFn;
  requestTimeoutMs?: number;
  /** Static headers for agents authenticated by API key (only used without a TokenProvider). */
  headers?: Record<string, string>;
  /** Name used in log messages. */
  label?: string;
  retry?: Partial<RetryPolicy>;
  /** Log each tool call (tool, endpoint, arguments), never credentials. */
  logPayloads?: boolean;
  /**
   * A local server: the transport to a newly started process, made for each session. Without it, the client
   * speaks Streamable HTTP to `endpoint.url`. A local server's session ends with its process, and the next
   * request starts it again.
   */
  transport?: () => Transport;
  /** With `transport`: when the server may start again after it failed (see RestartPolicy). */
  restarts?: RestartPolicy;
}

/** What a site sends between and during calls, for the agent that uses the client. */
export interface PlainClientEvents {
  /** The site's tool list changed. */
  toolsChanged?: () => void;
  /** The site's resource or resource template list changed. */
  resourcesChanged?: () => void;
  /** A resource the bridge subscribed to changed (its URI as the site names it). */
  resourceUpdated?: (uri: string) => void;
  /** The site's prompt list changed. */
  promptsChanged?: () => void;
  /** A log message from the site. */
  log?: (params: LoggingMessageNotification['params']) => void;
  /**
   * What the bridge tells the site it supports (elicitation, sampling), read when a session starts:
   * only what the MCP client itself supports, so a site never asks for something that can't be passed on.
   */
  capabilities?: () => ClientCapabilities;
  /** The MCP client's roots, for a local server that may have them (only asked when `capabilities` declares roots). */
  roots?: (signal: AbortSignal) => Promise<ListRootsResult>;
}

/**
 * Where a site's requests to the client go during one call: to the MCP client, as part of the
 * client's own request. Outside a call, a site's requests are refused.
 */
export interface SiteRelay {
  elicit(params: ElicitRequest['params'], signal: AbortSignal): Promise<ElicitResult>;
  sample(params: CreateMessageRequest['params'], signal: AbortSignal): Promise<CreateMessageResult | CreateMessageResultWithTools>;
}

/** A call in progress: its relay, and its idle timer, which pauses while a relayed request waits for the user. */
interface ActiveCall {
  relay: SiteRelay;
  waiting: number;
  touch(): void;
}

/**
 * A stream that fails once more than `maxBytes` pass through it, or (for event streams)
 * once one event is over `maxEventBytes`. Events end at a blank line.
 */
export function bounded(body: ReadableStream<Uint8Array>, { maxBytes, maxEventBytes }: { maxBytes: number; maxEventBytes?: number }, what: string): ReadableStream<Uint8Array> {
  let total = 0;
  let event = 0;
  // Whether the last line seen was ended (a following line end makes a blank line).
  let lineEnded = false;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > maxBytes) return controller.error(new Error(`${what} exceeded ${maxBytes} bytes`));
        if (maxEventBytes !== undefined) {
          // Line by line with the native search, not byte by byte: a 16 MiB result took 80 ms in a JS loop.
          // A \r inside a line counts towards the event; a line of only \r is blank.
          for (let start = 0; start < chunk.byteLength; ) {
            const newline = chunk.indexOf(0x0a, start);
            const end = newline < 0 ? chunk.byteLength : newline;
            const length = end - start;
            if (length > 0 && !(length === 1 && chunk[start] === 0x0d)) {
              lineEnded = false;
              event += length;
              if (event > maxEventBytes) return controller.error(new Error(`An event from ${what} exceeded ${maxEventBytes} bytes`));
            }
            if (newline < 0) break;
            if (lineEnded) event = 0;
            lineEnded = true;
            start = newline + 1;
          }
        }
        controller.enqueue(chunk);
      },
    }),
  );
}

/** The JSON-RPC method of a request body, if it is one message. */
function methodOf(body: unknown): string | undefined {
  if (typeof body !== 'string') return undefined;
  try {
    const parsed = JSON.parse(body) as { method?: unknown };
    return typeof parsed.method === 'string' ? parsed.method : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The bridge's fetch for one site's transport: see the module comment. `url` must be the site's URL:
 * the transport sends nothing anywhere else, and a request elsewhere is refused before credentials are added.
 */
export function siteFetch(
  url: string,
  auth: TokenProvider | undefined,
  { fetchFn = fetch, headers = {}, label = url, retry = DEFAULT_RETRY, timeoutMs = 120_000 }: { fetchFn?: FetchFn; headers?: Record<string, string>; label?: string; retry?: RetryPolicy; timeoutMs?: number } = {},
): FetchFn {
  assertSecureUrl(url, 'MCP server');
  const target = new URL(url).href;
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const href = input instanceof Request ? input.url : new URL(input).href;
    if (href !== target) throw new Error(`${label}: refused a request to ${oneLine(href, 200)}, which is not the MCP server's URL`);
    const method = init.method ?? 'GET';
    const rpc = method === 'POST' ? methodOf(init.body) : undefined;
    const idempotent = method !== 'POST' || (rpc !== undefined && (SAFE_METHODS.has(rpc) || rpc.startsWith('notifications/')));
    const signal = init.signal ?? AbortSignal.timeout(timeoutMs);
    const send = (credentials: Record<string, string>): Promise<Response> =>
      withRetries(
        () => {
          const trace = currentTrace();
          const merged = new Headers(init.headers);
          for (const [key, value] of Object.entries(credentials)) merged.set(key, value);
          if (trace) merged.set('traceparent', traceparent(trace));
          // A redirect must never carry the credentials or replay the request elsewhere.
          return fetchFn(target, { ...init, headers: merged, signal, redirect: 'error' });
        },
        { idempotent, signal, label: `${label} ${rpc ?? method}`, policy: retry },
      );
    let res: Response;
    if (!auth) res = await send(headers);
    else {
      const token = await auth.accessToken();
      res = await send({ authorization: `Bearer ${token}` });
      if (res.status === 401) {
        await res.body?.cancel();
        const renewed = (await auth.renew(token)).accessToken;
        res = await send({ authorization: `Bearer ${renewed}` });
      }
    }
    if (!res.body) return res;
    // A tool call's result may carry images and files; everything else is held to the usual bound.
    const max = rpc && LARGE_RESULTS.has(rpc) ? MAX_TOOL_RESULT_BYTES : MAX_RESPONSE_BYTES;
    const stream = res.headers.get('content-type')?.includes('text/event-stream');
    const declared = Number(res.headers.get('content-length'));
    if (!stream && Number.isFinite(declared) && declared > max) {
      await res.body.cancel();
      throw new Error(`Response from ${label} is too large (${declared} bytes)`);
    }
    // The standing stream (GET) lasts for the session, so it has no total; each event is still bounded.
    const limits = stream
      ? { maxBytes: method === 'GET' ? Number.POSITIVE_INFINITY : 2 * max, maxEventBytes: method === 'GET' ? MAX_TOOL_RESULT_BYTES : max }
      : { maxBytes: max };
    return new Response(bounded(res.body, limits, label), { status: res.status, statusText: res.statusText, headers: res.headers });
  }) as FetchFn;
}

/** An HTTP failure the transport reports, as the bridge's HttpError (which the error advice understands). */
function asHttpError(err: unknown, url: string): unknown {
  if (err instanceof StreamableHTTPError && typeof err.code === 'number' && err.code >= 400) {
    return new HttpError(url, err.code, err.message.replace(/^Streamable HTTP error: (Error POSTing to endpoint: )?/, ''));
  }
  return err;
}

/** The server dropped our session (HTTP 404 to a request carrying it): the request was not processed. */
const sessionExpired = (err: unknown, hadSession: boolean): boolean => hadSession && err instanceof StreamableHTTPError && err.code === 404;

/** A session with a server: the SDK client, its transport, and whether the server was given roots. */
interface Session {
  client: Client;
  transport: Transport;
  roots?: boolean;
}

/** Plain MCP mode's client to one MCP server (one site). */

/** Output-schema validators, compiled once per distinct schema and shared by every site. */
const ajv = new AjvJsonSchemaValidator();
const compiled = new Map<string, JsonSchemaValidator<unknown>>();
/** Distinct output schemas kept compiled at most; the oldest is dropped first. */
export const MAX_COMPILED_SCHEMAS = 2048;

/**
 * Validates a tool's structured content against its output schema, compiling the schema on the first
 * result rather than on every tool list (the SDK asks for a validator per tool each time a site lists,
 * and compiling 1,000 schemas blocks for a quarter of a second). Equal schemas share one validator.
 */
export const lazyValidator: jsonSchemaValidator = {
  getValidator<T>(schema: JsonSchemaType): JsonSchemaValidator<T> {
    let validate: JsonSchemaValidator<unknown> | undefined;
    return (input) => {
      if (!validate) {
        const key = JSON.stringify(schema);
        validate = compiled.get(key);
        if (!validate) {
          validate = ajv.getValidator(schema);
          if (compiled.size >= MAX_COMPILED_SCHEMAS) compiled.delete(compiled.keys().next().value!);
          compiled.set(key, validate);
        }
      }
      return validate(input) as ReturnType<JsonSchemaValidator<T>>;
    };
  },
};
export class PlainMcpClient {
  readonly endpoint: Endpoint;
  /** The A2A tools the profile names (hidden from the forwarded tools), if any. */
  readonly tools: ToolMap | undefined;
  readonly #fetch: FetchFn | undefined;
  readonly #transport: (() => Transport) | undefined;
  readonly #restarts: RestartPolicy | undefined;
  readonly #timeoutMs: number;
  readonly #label: string;
  readonly #logPayloads: boolean;
  #client: Promise<Session> | undefined;
  #events: PlainClientEvents = {};
  /** Calls in progress that relay requests, oldest first. */
  readonly #calls: ActiveCall[] = [];
  #level: LoggingLevel | undefined;
  #closed = false;

  constructor(endpoint: Endpoint, tools: ToolMap | undefined, auth: TokenProvider | undefined, opts: PlainClientOptions = {}) {
    this.endpoint = endpoint;
    this.tools = tools;
    this.#timeoutMs = opts.requestTimeoutMs ?? 120_000;
    this.#label = opts.label ?? endpoint.url;
    this.#logPayloads = opts.logPayloads ?? false;
    this.#transport = opts.transport;
    this.#restarts = opts.restarts;
    // Credentials are only ever sent to this URL (checked here, before anything is sent).
    this.#fetch = opts.transport
      ? undefined
      : siteFetch(endpoint.url, auth, {
          ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}),
          headers: auth ? {} : { ...opts.headers },
          label: this.#label,
          retry: { ...DEFAULT_RETRY, ...opts.retry },
          timeoutMs: this.#timeoutMs,
        });
  }

  /** Where the site's notifications go. Set again by each user of the client; the latest wins. */
  watch(events: PlainClientEvents): void {
    this.#events = events;
  }

  /** The log level to ask the site for (passed on now if connected, else when connecting). */
  async setLoggingLevel(level: LoggingLevel): Promise<void> {
    this.#level = level;
    if (!this.#client) return;
    const { client } = await this.#client;
    await this.#applyLevel(client);
  }

  /** The server's tools, read page by page within the bounds. */
  async listTools(): Promise<Tool[]> {
    return this.#inSession(async (client) => {
      const tools: Tool[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_TOOL_PAGES; page++) {
        const list = await client.listTools(cursor ? { cursor } : {}, { timeout: this.#timeoutMs });
        for (const tool of list.tools) if (tools.length < MAX_TOOLS) tools.push(tool);
        cursor = list.nextCursor;
        if (!cursor) break;
      }
      return tools;
    });
  }

  /**
   * Calls one tool and returns its result as the server sent it. Aborting `signal` cancels the call on
   * the server too (`notifications/cancelled`). With `onprogress`, the server is asked for progress.
   * With `relay`, the site's elicitation and sampling requests during the call go there; the call's
   * timeout then counts only time without progress, and stops while the user is asked.
   */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    { signal, onprogress, relay }: { signal?: AbortSignal; onprogress?: (progress: Progress) => void; relay?: SiteRelay } = {},
  ): Promise<CallToolResult> {
    return this.#inSession(async (client) => {
      if (this.#logPayloads) log(payloadLine(this.#label, `tools/call ${name}`, { url: this.endpoint.url, params: args, headers: {} }));
      if (!relay) {
        const result = await client.callTool({ name, arguments: args }, CallToolResultSchema, {
          timeout: this.#timeoutMs,
          ...(signal ? { signal } : {}),
          ...(onprogress ? { onprogress, resetTimeoutOnProgress: true, maxTotalTimeout: this.#timeoutMs * 5 } : {}),
        });
        return result as CallToolResult;
      }
      // The SDK's timeout can't pause while the user answers a site's question, so the call has its own.
      const idle = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      const call: ActiveCall = {
        relay,
        waiting: 0,
        touch: () => {
          clearTimeout(timer);
          if (call.waiting === 0) {
            timer = setTimeout(() => idle.abort(new DOMException(`No answer from ${this.#label} within ${this.#timeoutMs} ms`, 'TimeoutError')), this.#timeoutMs);
          }
        },
      };
      call.touch();
      this.#calls.push(call);
      try {
        const result = await client.callTool({ name, arguments: args }, CallToolResultSchema, {
          // Bounded by the idle timer above instead.
          timeout: 2 ** 31 - 1,
          signal: signal ? AbortSignal.any([signal, idle.signal]) : idle.signal,
          onprogress: (p) => {
            call.touch();
            onprogress?.(p);
          },
        });
        return result as CallToolResult;
      } finally {
        clearTimeout(timer);
        this.#calls.splice(this.#calls.indexOf(call), 1);
      }
    });
  }

  /**
   * Passes a site's request to the call it belongs to. A request names no call, so when several run on
   * this site at once, the latest one gets it. With no call running, the request is refused.
   */
  async #relayed<T>(what: string, send: (relay: SiteRelay) => Promise<T>): Promise<T> {
    const call = this.#calls.at(-1);
    if (!call) throw new McpError(ErrorCode.InvalidRequest, `${DISPLAY_NAME} passes on ${what} only during a tool call`);
    call.waiting++;
    call.touch();
    try {
      return await send(call.relay);
    } finally {
      call.waiting--;
      call.touch();
    }
  }

  /** What the site's server supports (starts a session if there is none). */
  async serverCapabilities(): Promise<ServerCapabilities> {
    return this.#inSession(async (client) => client.getServerCapabilities() ?? {});
  }

  /**
   * Runs one request that is safe to repeat (lists, reads, prompts, completions, subscriptions) in the
   * current session, starting a new one once if the site dropped ours.
   */
  async use<T>(fn: (client: Client, timeout: { timeout: number }) => Promise<T>): Promise<T> {
    return this.#inSession((client) => fn(client, { timeout: this.#timeoutMs }));
  }

  /** The MCP client's roots changed: told to the server if its session has them. */
  async rootsChanged(): Promise<void> {
    if (!this.#client) return;
    const { client, roots } = await this.#client;
    if (roots) await client.sendRootsListChanged();
  }

  /** Ends the session and the standing stream. */
  async close(): Promise<void> {
    this.#closed = true;
    const current = this.#client;
    this.#client = undefined;
    if (current) await current.then(({ client }) => client.close()).catch(() => undefined);
  }

  async #connect(): Promise<Session> {
    if (this.#closed) throw new Error(`${this.#label}: the connection was closed`);
    const restarts = this.#restarts;
    if (restarts) {
      const givenUp = restarts.givenUp;
      if (givenUp) throw new Error(`The local server ${this.#label} is not started again: ${givenUp}`);
      const delay = restarts.delayMs;
      if (delay > 0) {
        log(`${this.#label}: starting the server again in ${Math.ceil(delay / 1000)} s`);
        await new Promise((resolve) => setTimeout(resolve, delay).unref());
        if (this.#closed) throw new Error(`${this.#label}: the connection was closed`);
      }
    }
    const capabilities = this.#events.capabilities?.() ?? {};
    const client = new Client({ name: APP_NAME, version: VERSION }, { capabilities, jsonSchemaValidator: lazyValidator });
    if (capabilities.elicitation) {
      client.setRequestHandler(ElicitRequestSchema, (request, extra) => this.#relayed('a question to the user', (relay) => relay.elicit(request.params, extra.signal)));
    }
    const roots = this.#events.roots;
    if (capabilities.roots && roots) client.setRequestHandler(ListRootsRequestSchema, (_request, extra) => roots(extra.signal));
    if (capabilities.sampling) {
      client.setRequestHandler(CreateMessageRequestSchema, (request, extra) => this.#relayed('a request for the model', (relay) => relay.sample(request.params, extra.signal)));
    }
    // The SDK reports a failed standing stream here; the next call starts again if needed.
    client.onerror = (err) => log(`${this.#label}: ${oneLine(err.message, 300)}`);
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => this.#events.toolsChanged?.());
    client.setNotificationHandler(ResourceListChangedNotificationSchema, () => this.#events.resourcesChanged?.());
    client.setNotificationHandler(ResourceUpdatedNotificationSchema, (n) => this.#events.resourceUpdated?.(n.params.uri));
    client.setNotificationHandler(PromptListChangedNotificationSchema, () => this.#events.promptsChanged?.());
    client.setNotificationHandler(LoggingMessageNotificationSchema, (n) => this.#events.log?.(n.params));
    const transport: Transport = this.#transport
      ? this.#transport()
      : new StreamableHTTPClientTransport(new URL(this.endpoint.url), {
          fetch: this.#fetch!,
          // A dropped standing stream is opened again a few times; calls don't depend on it.
          reconnectionOptions: { initialReconnectionDelay: 1_000, maxReconnectionDelay: 30_000, reconnectionDelayGrowFactor: 2, maxRetries: 3 },
        });
    try {
      await client.connect(transport, { timeout: this.#timeoutMs });
    } catch (err) {
      await client.close().catch(() => undefined);
      restarts?.failed(`it could not start: ${oneLine(err instanceof Error ? err.message : String(err), 300)}`);
      throw asHttpError(err, this.endpoint.url);
    }
    if (!client.getServerCapabilities()?.tools) {
      await client.close().catch(() => undefined);
      throw new Error(`${this.#transport ? `The local server ${this.#label}` : `The MCP server at ${this.endpoint.url}`} offers no tools`);
    }
    await this.#applyLevel(client);
    const session: Session = { client, transport, roots: Boolean(capabilities.roots && roots) };
    if (this.#transport) {
      // The process ended (it exited, or broke the protocol): the next request starts it again.
      const previous = client.onclose;
      client.onclose = () => {
        previous?.();
        if (!this.#closed) restarts?.failed((transport as { failure?: string }).failure ?? 'it stopped');
        void this.#client?.then(
          (current) => {
            if (current === session) this.#client = undefined;
          },
          () => undefined,
        );
      };
    }
    return session;
  }

  async #applyLevel(client: Client): Promise<void> {
    if (!this.#level || !client.getServerCapabilities()?.logging) return;
    await client.setLoggingLevel(this.#level).catch((err: unknown) => log(`${this.#label}: could not set the log level: ${oneLine(String(err), 200)}`));
  }

  /** Runs `fn` with the current session, starting a new one once if the server dropped ours. */
  async #inSession<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      if (!this.#client) {
        const starting = this.#connect();
        this.#client = starting;
        starting.catch(() => {
          if (this.#client === starting) this.#client = undefined;
        });
      }
      const current = this.#client;
      const { client, transport } = await current;
      const hadSession = transport.sessionId !== undefined;
      try {
        return await fn(client);
      } catch (err) {
        if (!sessionExpired(err, hadSession) || attempt > 0) throw asHttpError(err, this.endpoint.url);
        if (this.#client === current) this.#client = undefined;
        await client.close().catch(() => undefined);
        log(`${this.#label}: the MCP server ended the session; starting a new one`);
      }
    }
  }
}
