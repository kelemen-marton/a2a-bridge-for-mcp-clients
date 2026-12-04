/**
 * Minimal A2A JSON-RPC client. Speaks v0.3 or v1.x (1.0, 1.1) depending on the
 * agent card, and normalises Tasks and Messages from any version into one shape.
 */
import { randomUUID } from 'node:crypto';
import { isV1, type Endpoint, type ProtocolVersion } from './card.ts';
import { assertSecureUrl, HttpError, parseJson, readTextLimited, sameOrigin, type FetchFn } from './http.ts';
import { DEFAULT_RETRY, withRetries, type RetryPolicy } from './retry.ts';
import { oneLine } from './text.ts';
import { currentTrace, traceparent } from './trace.ts';
import { log } from './log.ts';
import { sseData } from './sse.ts';

// ---------------------------------------------------------------- Version-specific wire format

export interface Methods {
  send: string;
  stream: string;
  get: string;
  cancel: string;
  /** The authenticated (extended) agent card. */
  extendedCard: string;
  /** Re-attach to a running task's stream. */
  subscribe: string;
}

export function methodsFor(version: ProtocolVersion): Methods {
  return isV1(version)
    ? { send: 'SendMessage', stream: 'SendStreamingMessage', get: 'GetTask', cancel: 'CancelTask', extendedCard: 'GetExtendedAgentCard', subscribe: 'SubscribeToTask' }
    : { send: 'message/send', stream: 'message/stream', get: 'tasks/get', cancel: 'tasks/cancel', extendedCard: 'agent/getAuthenticatedExtendedCard', subscribe: 'tasks/resubscribe' };
}

/**
 * Header that selects v1.x semantics; servers treat its absence as v0.3. A 1.1
 * server only sends 1.1 events (such as `messageUpdate`) to clients that ask for 1.1.
 */
export function versionHeaders(version: ProtocolVersion): Record<string, string> {
  return isV1(version) ? { 'A2A-Version': version } : {};
}

export interface OutgoingMessage {
  text: string;
  contextId?: string;
  taskId?: string;
  messageId?: string;
  /** Sent as `message.metadata`, e.g. to address a specific agent behind the endpoint. */
  metadata?: Record<string, unknown>;
  /**
   * v1.x only: structured input sent as a `data` part with this media type,
   * e.g. a skill's canonical input mode (media-type-schemas extension).
   */
  data?: { mediaType: string; value: unknown };
  /** Media types the client prefers in the answer, ahead of the defaults. */
  acceptedOutputModes?: string[];
}

/**
 * `stream`: the answer arrives over one SSE response.
 * `poll`: the server returns as soon as a task exists and we poll for the result.
 */
export type SendMode = 'stream' | 'poll';

const ACCEPTED_OUTPUT_MODES = ['text/plain', 'text/markdown', 'application/json'];

/** Builds `SendMessage` / `message/send` (or the streaming variant's) params. */
export function buildSendParams(version: ProtocolVersion, msg: OutgoingMessage, mode: SendMode = 'poll'): Record<string, unknown> {
  const messageId = msg.messageId ?? randomUUID();
  const acceptedOutputModes = [...new Set([...(msg.acceptedOutputModes ?? []), ...ACCEPTED_OUTPUT_MODES])];
  const ids = {
    ...(msg.contextId ? { contextId: msg.contextId } : {}),
    ...(msg.taskId ? { taskId: msg.taskId } : {}),
    ...(msg.metadata && Object.keys(msg.metadata).length ? { metadata: msg.metadata } : {}),
  };
  if (isV1(version)) {
    const parts: Json[] = [{ text: msg.text }];
    if (msg.data) parts.push({ data: msg.data.value, mediaType: msg.data.mediaType });
    return {
      message: { messageId, role: 'ROLE_USER', parts, ...ids },
      configuration: {
        acceptedOutputModes,
        ...(mode === 'poll' ? { returnImmediately: true } : {}),
      },
    };
  }
  // v0.3 data parts carry no media type, so typed input is a v1.x feature.
  if (msg.data) throw new Error('Typed (data part) input needs A2A v1.0 or later');
  return {
    message: { kind: 'message', messageId, role: 'user', parts: [{ kind: 'text', text: msg.text }], ...ids },
    configuration: {
      acceptedOutputModes,
      ...(mode === 'poll' ? { blocking: false } : {}),
    },
  };
}

// ---------------------------------------------------------------- Normalised model

export type TaskState =
  | 'submitted'
  | 'working'
  | 'input-required'
  | 'auth-required'
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'rejected'
  | 'unknown';

/** v1.0 proto enum order, for servers that emit enum numbers instead of names. */
const PROTO_STATES = [
  'unknown',
  'submitted',
  'working',
  'completed',
  'failed',
  'canceled',
  'input-required',
  'rejected',
  'auth-required',
] as const;

const KNOWN_STATES = new Set<string>(PROTO_STATES);
const TERMINAL_STATES = new Set<TaskState>(['completed', 'failed', 'canceled', 'rejected']);
const INTERRUPTED_STATES = new Set<TaskState>(['input-required', 'auth-required']);

export const isTerminal = (state: TaskState): boolean => TERMINAL_STATES.has(state);
/** Terminal, or waiting on the caller: either way there is nothing more to wait for. */
export const isSettled = (state: TaskState): boolean => isTerminal(state) || INTERRUPTED_STATES.has(state);

/** Maps `TASK_STATE_INPUT_REQUIRED` (v1.0), `input-required` (v0.3) or a proto number to one form. */
export function normaliseState(raw: unknown): TaskState {
  let state: string | undefined;
  if (typeof raw === 'number') state = PROTO_STATES[raw];
  else if (typeof raw === 'string') state = raw.replace(/^TASK_STATE_/i, '').toLowerCase().replace(/_/g, '-');
  if (state === 'cancelled') state = 'canceled';
  return state && KNOWN_STATES.has(state) ? (state as TaskState) : 'unknown';
}

export type Role = 'user' | 'agent' | 'unknown';

export function normaliseRole(raw: unknown): Role {
  if (raw === 1) return 'user';
  if (raw === 2) return 'agent';
  const role = typeof raw === 'string' ? raw.replace(/^ROLE_/i, '').toLowerCase() : '';
  return role === 'user' || role === 'agent' ? role : 'unknown';
}

export interface NormalisedMessage {
  role: Role;
  text: string;
  contextId?: string;
  taskId?: string;
}

export interface NormalisedTask {
  id: string;
  contextId?: string;
  state: TaskState;
  /** Text of the status message (often the agent's question or error). */
  statusText: string;
  /** When the current status was set, if the agent says. */
  statusTimestamp?: string;
  /** Concatenated text of all artifacts (the agent's answer). */
  artifactText: string;
  /** Messages in order: v0.3/v1.0 `history`, or the v1.1 `timeline` when there is no history. */
  history: NormalisedMessage[];
  /** v1.1: the task's mutation counter, to tell snapshots apart. */
  generation?: number;
}

export type SendResult = { kind: 'task'; task: NormalisedTask } | { kind: 'message'; message: NormalisedMessage };

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const optionalString = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
/** int64 fields arrive as JSON strings in proto JSON, or as numbers from lenient servers. */
const optionalInt = (v: unknown): number | undefined => {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  return typeof n === 'number' && Number.isSafeInteger(n) ? n : undefined;
};

/** Data parts are indented only when small and shallow: indentation grows with depth squared. */
const MAX_PRETTY_JSON_CHARS = 20_000;
const MAX_PRETTY_JSON_DEPTH = 20;
/** Deeper data is not shown: JSON.stringify recurses and would overflow the stack. */
const MAX_DATA_DEPTH = 100;

/** A data part's JSON: indented when small and shallow, on one line when large, a note when too deep. */
function dataJson(data: unknown): string {
  const depth = dataDepth(data, MAX_DATA_DEPTH);
  if (depth > MAX_DATA_DEPTH) return `"(data nested more than ${MAX_DATA_DEPTH} levels deep, not shown)"`;
  const compact = JSON.stringify(data) ?? 'null';
  if (compact.length > MAX_PRETTY_JSON_CHARS || depth > MAX_PRETTY_JSON_DEPTH) return compact;
  return JSON.stringify(data, null, 2);
}

/** How deeply arrays and objects nest in parsed JSON, counted without recursion and only up to limit + 1. */
function dataDepth(data: unknown, limit: number): number {
  let max = 0;
  const stack: Array<[unknown, number]> = [[data, 0]];
  while (stack.length) {
    const [value, depth] = stack.pop()!;
    if (value === null || typeof value !== 'object') continue;
    max = Math.max(max, depth + 1);
    if (max > limit) return max;
    for (const child of Array.isArray(value) ? value : Object.values(value)) stack.push([child, depth + 1]);
  }
  return max;
}

/**
 * Renders one part as text. v0.3 parts carry `kind` (`text`/`data`/`file`);
 * v1.0 parts are a oneof of `text`/`data`/`url`/`raw`.
 */
function partToText(part: unknown): string | undefined {
  if (!isObject(part)) return undefined;
  if (typeof part['text'] === 'string') return part['text'];
  if ('data' in part) {
    // A schema-described media type (v1.x `mediaType`) tells the reader what the JSON is.
    const mediaType = optionalString(part['mediaType']);
    const label = mediaType && !/^application\/json$/i.test(mediaType) ? `${mediaType}:\n` : '';
    return `${label}\`\`\`json\n${dataJson(part['data'])}\n\`\`\``;
  }

  const file = isObject(part['file']) ? part['file'] : undefined;
  const name = optionalString(file?.['name']) ?? optionalString(part['filename']);
  const uri = optionalString(file?.['uri']) ?? optionalString(part['url']);
  if (file || uri || 'raw' in part) {
    return `[file${name ? ` ${name}` : ''}${uri ? `: ${uri}` : ' (inline content omitted)'}]`;
  }
  return undefined;
}

const isTextPart = (part: unknown): boolean => isObject(part) && typeof part['text'] === 'string';

/**
 * Renders parts as text. In a message, parts are separate pieces and go on
 * separate lines. In an artifact, consecutive text parts are fragments of one
 * output (streamed appends are stored as extra parts), so they are joined
 * directly; data and file parts still get their own lines.
 */
export function partsToText(parts: unknown, kind: 'message' | 'artifact' = 'message'): string {
  if (!Array.isArray(parts)) return '';
  let out = '';
  let previousWasText = false;
  for (const part of parts) {
    const text = partToText(part);
    if (!text) continue;
    const isText = isTextPart(part);
    if (out) out += kind === 'artifact' && isText && previousWasText ? '' : '\n';
    out += text;
    previousWasText = isText;
  }
  return out;
}

export function normaliseMessage(raw: unknown): NormalisedMessage {
  const msg = isObject(raw) ? raw : {};
  return {
    role: normaliseRole(msg['role']),
    text: partsToText(msg['parts']),
    contextId: optionalString(msg['contextId']),
    taskId: optionalString(msg['taskId']),
  };
}

const joinArtifacts = (texts: Iterable<string>): string => [...texts].filter((t) => t).join('\n\n');

/**
 * v1.1 `timeline`: generation-ordered client messages and agent statuses.
 * Entry kinds this bridge does not know are skipped, as the spec requires.
 */
function timelineMessages(timeline: unknown): NormalisedMessage[] {
  if (!Array.isArray(timeline)) return [];
  return timeline
    .filter(isObject)
    .map((entry, i) => ({ entry, order: optionalInt(entry['generation']) ?? i }))
    .sort((a, b) => a.order - b.order)
    .flatMap(({ entry }) => {
      if (isObject(entry['message'])) return [normaliseMessage(entry['message'])];
      const status = isObject(entry['status']) ? entry['status'] : undefined;
      return status && isObject(status['message']) ? [normaliseMessage(status['message'])] : [];
    });
}

export function normaliseTask(raw: unknown): NormalisedTask {
  if (!isObject(raw) || typeof raw['id'] !== 'string') throw new Error('A2A response did not contain a task');
  const status = isObject(raw['status']) ? raw['status'] : {};
  const artifacts = Array.isArray(raw['artifacts']) ? raw['artifacts'] : [];
  const history = Array.isArray(raw['history']) && raw['history'].length ? raw['history'].map(normaliseMessage) : timelineMessages(raw['timeline']);
  const generation = optionalInt(raw['generation']);
  return {
    id: raw['id'],
    contextId: optionalString(raw['contextId']),
    state: normaliseState(status['state']),
    statusTimestamp: optionalString(status['timestamp']),
    statusText: isObject(status['message']) ? partsToText(status['message']['parts']) : '',
    artifactText: joinArtifacts(artifacts.map((a) => (isObject(a) ? partsToText(a['parts'], 'artifact') : ''))),
    history,
    ...(generation !== undefined ? { generation } : {}),
  };
}

/** v1.0 wraps results as `{task}` / `{message}`; v0.3 returns the object tagged with `kind`. */
export function normaliseSendResult(raw: unknown): SendResult {
  if (!isObject(raw)) throw new Error('A2A response had no result object');
  if (isObject(raw['task'])) return { kind: 'task', task: normaliseTask(raw['task']) };
  if (isObject(raw['message'])) return { kind: 'message', message: normaliseMessage(raw['message']) };
  if (raw['kind'] === 'message' || (!('status' in raw) && 'parts' in raw)) {
    return { kind: 'message', message: normaliseMessage(raw) };
  }
  return { kind: 'task', task: normaliseTask(raw) };
}

/** GetTask/CancelTask return a bare Task, but tolerate a `{task}` wrapper too. */
export function unwrapTask(raw: unknown): NormalisedTask {
  return normaliseTask(isObject(raw) && isObject(raw['task']) ? raw['task'] : raw);
}

/** The best human-readable answer a task currently has. */
export function answerText(task: NormalisedTask): string {
  if (task.artifactText) return task.artifactText;
  if (task.statusText) return task.statusText;
  return [...task.history].reverse().find((m) => m.role === 'agent' && m.text)?.text ?? '';
}

export type AskResult =
  | { kind: 'message'; message: NormalisedMessage }
  | { kind: 'task'; task: NormalisedTask; timedOut: boolean };

// ---------------------------------------------------------------- Streaming events

type StreamEvent =
  | { kind: 'task'; body: Json }
  | { kind: 'message'; body: Json }
  | { kind: 'status'; body: Json }
  | { kind: 'artifact'; body: Json }
  | { kind: 'messageUpdate'; body: Json }
  | { kind: 'error'; body: Json };

/** A v1.1 `StreamError`: the server rejected the request without closing the stream. */
export class StreamRejectedError extends Error {
  readonly code: string;
  readonly referenceId: string | undefined;

  constructor(code: string, message: string | undefined, referenceId?: string) {
    super(`A2A stream error ${oneLine(code, 40)}${message ? `: ${oneLine(message, 300)}` : ''}`);
    this.name = 'StreamRejectedError';
    this.code = code;
    this.referenceId = referenceId;
  }
}

/**
 * v0.3 events are tagged with `kind`; v1.x wraps them as `{task}`, `{statusUpdate}`, ...
 * Unknown payload kinds are skipped (the v1.1 spec requires clients to keep reading).
 */
function classifyEvent(raw: Json): StreamEvent | undefined {
  switch (raw['kind']) {
    case 'task':
      return { kind: 'task', body: raw };
    case 'message':
      return { kind: 'message', body: raw };
    case 'status-update':
      return { kind: 'status', body: raw };
    case 'artifact-update':
      return { kind: 'artifact', body: raw };
  }
  if (isObject(raw['task'])) return { kind: 'task', body: raw['task'] };
  if (isObject(raw['statusUpdate'])) return { kind: 'status', body: raw['statusUpdate'] };
  if (isObject(raw['artifactUpdate'])) return { kind: 'artifact', body: raw['artifactUpdate'] };
  if (isObject(raw['messageUpdate'])) return { kind: 'messageUpdate', body: raw['messageUpdate'] };
  if (isObject(raw['error']) && typeof raw['error']['code'] === 'string') return { kind: 'error', body: raw['error'] };
  if (isObject(raw['message'])) return { kind: 'message', body: raw['message'] };
  if (typeof raw['id'] === 'string' && 'status' in raw) return { kind: 'task', body: raw };
  return undefined;
}

/** Agent behaviours that deviate from the A2A spec and must be opted into per agent. */
export interface Quirks {
  /**
   * Text deltas arrive with `append: false` while the artifact is still open
   * (`lastChunk: false`). Rovo does this. Spec semantics would replace the
   * artifact with each chunk, keeping only the last word.
   */
  streamDeltasWithoutAppend?: boolean;
}

/** A snapshot is at least as long as what it replaces; checking length first keeps short deltas O(1). */
const isSnapshotOf = (text: string, previous: string): boolean =>
  text.length >= previous.length && text.startsWith(previous);

/**
 * Whether an artifact chunk extends the text received so far. By the spec only
 * `append: true` does. With the `streamDeltasWithoutAppend` quirk, a chunk for
 * a still-open artifact also does, unless it is a cumulative snapshot
 * repeating the earlier text.
 */
export function isContinuation(
  event: Record<string, unknown>,
  previous: string | undefined,
  text: string,
  open: boolean,
  quirks: Quirks = {},
): boolean {
  if (previous === undefined) return false;
  if (event['append'] === true) return true;
  return quirks.streamDeltasWithoutAppend === true && open && !isSnapshotOf(text, previous);
}

/** Consecutive short, unrelated replace-chunks on an open artifact before we suggest the quirk. */
const DELTA_SUSPICION_THRESHOLD = 3;
const DELTA_MAX_CHARS = 40;

interface TaskDraft {
  id: string;
  contextId?: string;
  state: TaskState;
  statusText: string;
  statusTimestamp?: string;
  /** Artifact text by artifactId, so append chunks land on the right artifact. */
  artifacts: Map<string, string>;
  history: NormalisedMessage[];
  generation?: number;
}

/** Folds a stream of task snapshots, status updates and artifact chunks into one result. */
export class StreamAccumulator {
  #task: TaskDraft | undefined;
  #message: NormalisedMessage | undefined;
  #final = false;
  /** Set once a status update arrives; a leading task snapshot may still show the previous turn's state. */
  #statusSeen = false;
  /** Artifacts whose last chunk said `lastChunk: false`, i.e. more is coming. */
  readonly #open = new Set<string>();
  readonly #quirks: Quirks;
  #deltaLikeReplacements = 0;

  constructor(quirks: Quirks = {}) {
    this.#quirks = quirks;
  }

  /**
   * True when, without the delta quirk, several short open-artifact chunks in
   * a row replaced each other without being snapshots: the agent probably
   * streams deltas and the answer is being truncated. Only reported, never
   * acted on.
   */
  get suspectedDeltas(): boolean {
    return this.#deltaLikeReplacements >= DELTA_SUSPICION_THRESHOLD;
  }

  /** True once the stream has delivered everything worth waiting for. */
  get done(): boolean {
    if (this.#final) return true;
    if (this.#task) return this.#statusSeen && isSettled(this.#task.state);
    return this.#message !== undefined;
  }

  apply(raw: unknown): void {
    const event = isObject(raw) ? classifyEvent(raw) : undefined;
    if (!event) return;
    const { body } = event;

    switch (event.kind) {
      case 'task': {
        const task = normaliseTask(body);
        const artifacts = new Map(this.#task?.id === task.id ? this.#task.artifacts : []);
        for (const [i, a] of (Array.isArray(body['artifacts']) ? body['artifacts'] : []).entries()) {
          if (isObject(a)) artifacts.set(optionalString(a['artifactId']) ?? `#${i}`, partsToText(a['parts'], 'artifact'));
        }
        this.#task = { ...task, artifacts };
        return;
      }
      case 'message': {
        const message = normaliseMessage(body);
        if (this.#task) this.#task.history.push(message);
        else this.#message = message;
        return;
      }
      case 'messageUpdate': {
        // v1.1: a message appended to the task, typically client input echoed back.
        const task = this.#ensureTask(body);
        if (task && isObject(body['message'])) task.history.push(normaliseMessage(body['message']));
        this.#trackGeneration(body);
        return;
      }
      case 'error':
        throw new StreamRejectedError(String(body['code']), optionalString(body['message']), optionalString(body['referenceId']));
      case 'status': {
        const task = this.#ensureTask(body);
        if (!task) return;
        const status = isObject(body['status']) ? body['status'] : {};
        task.state = normaliseState(status['state']);
        this.#statusSeen = true;
        task.statusTimestamp = optionalString(status['timestamp']);
        task.statusText = isObject(status['message']) ? partsToText(status['message']['parts']) : '';
        this.#trackGeneration(body);
        if (body['final'] === true) this.#final = true;
        return;
      }
      case 'artifact': {
        const task = this.#ensureTask(body);
        const artifact = isObject(body['artifact']) ? body['artifact'] : undefined;
        if (!task || !artifact) return;
        const id = optionalString(artifact['artifactId']) ?? `#${task.artifacts.size}`;
        const text = partsToText(artifact['parts'], 'artifact');
        const previous = task.artifacts.get(id);
        const open = this.#open.has(id);
        const extend = isContinuation(body, previous, text, open, this.#quirks);
        if (!extend && open && previous !== undefined && !isSnapshotOf(text, previous)) {
          this.#deltaLikeReplacements = text.length <= DELTA_MAX_CHARS ? this.#deltaLikeReplacements + 1 : 0;
        }
        task.artifacts.set(id, extend && previous !== undefined ? previous + text : text);
        // v1.0 (protobuf JSON) omits `lastChunk: false`, so only an explicit true closes the artifact.
        if (body['lastChunk'] === true) this.#open.delete(id);
        else this.#open.add(id);
        this.#trackGeneration(body);
        return;
      }
    }
  }

  result(timedOut = false): AskResult | undefined {
    const draft = this.#task;
    if (draft) {
      const { artifacts, ...rest } = draft;
      return { kind: 'task', task: { ...rest, artifactText: joinArtifacts(artifacts.values()) }, timedOut };
    }
    return this.#message ? { kind: 'message', message: this.#message } : undefined;
  }

  /** v1.1 update events carry the task's generation after the update. */
  #trackGeneration(body: Json): void {
    const generation = optionalInt(body['generation']);
    if (this.#task && generation !== undefined && generation > (this.#task.generation ?? 0)) this.#task.generation = generation;
  }

  #ensureTask(body: Json): TaskDraft | undefined {
    const id = optionalString(body['taskId']);
    if (!this.#task && id) {
      this.#task = {
        id,
        contextId: optionalString(body['contextId']),
        state: 'unknown',
        statusText: '',
        artifacts: new Map(),
        history: [],
      };
    }
    return this.#task;
  }
}

// ---------------------------------------------------------------- JSON-RPC transport

export interface TokenProvider {
  accessToken(): Promise<string>;
  /** Called after a 401 with the rejected token; must return fresh credentials or throw. */
  renew(rejectedToken?: string): Promise<{ accessToken: string }>;
}

export class JsonRpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    // The message is the agent's text: one short line.
    super(`A2A error ${code}: ${oneLine(message, 300)}`);
    this.name = 'JsonRpcError';
    this.code = code;
    this.data = data;
  }
}

/** A2A `TaskNotFoundError`: the agent no longer knows the task (e.g. the app was reinstalled). */
export const TASK_NOT_FOUND = -32001;
export const isTaskNotFound = (err: unknown): boolean => err instanceof JsonRpcError && err.code === TASK_NOT_FOUND;

interface JsonRpcResponse {
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

function rpcError(body: JsonRpcResponse): JsonRpcError | undefined {
  const { error } = body;
  if (!isObject(error) || typeof error['code'] !== 'number') return undefined;
  return new JsonRpcError(error['code'], typeof error['message'] === 'string' ? error['message'] : 'Unknown error', error['data']);
}

/**
 * Per-request routing to one agent behind an endpoint, chosen from what the
 * agent's card advertises (see addressing.ts).
 */
export interface Routing {
  /** v1.x `tenant`; defaults to the endpoint's own (sent on every request, spec §8.3.2). */
  tenant?: string;
  /** The JSON-RPC URL of the interface declaring that tenant. */
  url?: string;
  /** Extension URIs to activate, sent as `A2A-Extensions` (v1.x) or `X-A2A-Extensions` (v0.3). */
  extensions?: string[];
}

/** Bounds on one streamed answer, so a misbehaving server cannot exhaust memory. */
const STREAM_LIMITS = { maxEventBytes: 1024 * 1024, maxTotalBytes: 8 * 1024 * 1024 };

export interface A2AClientOptions {
  fetchFn?: FetchFn;
  requestTimeoutMs?: number;
  /** Static headers for agents authenticated by API key (only used without a TokenProvider). */
  headers?: Record<string, string>;
  quirks?: Quirks;
  /** Name used in log messages. */
  label?: string;
  /** Retry behaviour (tests shorten the waits). */
  retry?: Partial<RetryPolicy>;
  /** Log each JSON-RPC request (method, endpoint, routing headers, params), never credentials. */
  logPayloads?: boolean;
}

/**
 * What the rest of the bridge needs from a connection to an agent: A2A
 * JSON-RPC over HTTP (`A2AClient`), or A2A carried over MCP tools
 * (`McpToolsClient`, polling only).
 */
export interface AgentClient {
  readonly endpoint: Endpoint;
  sendMessage(msg: OutgoingMessage, routing?: Routing): Promise<SendResult>;
  streamMessage(msg: OutgoingMessage, opts: { timeoutMs: number; routing?: Routing }): Promise<AskResult>;
  resubscribe?(taskId: string, opts: { timeoutMs: number; routing?: Routing }): Promise<AskResult>;
  getTask(id: string, routing?: Routing, opts?: { timeoutMs?: number }): Promise<NormalisedTask>;
  cancelTask(id: string, routing?: Routing): Promise<NormalisedTask>;
  /** The authenticated (extended) agent card. */
  getExtendedCard(routing?: Routing): Promise<unknown>;
  /** A card served next to the endpoint, behind the same sign-in; absent when the transport has none. */
  getEndpointCard?(): Promise<unknown>;
  /** Where `getEndpointCard` looks, for log messages. */
  readonly endpointCardUrl?: string;
}

export class A2AClient implements AgentClient {
  readonly endpoint: Endpoint;
  readonly #auth: TokenProvider | undefined;
  readonly #headers: Record<string, string>;
  readonly #fetch: FetchFn;
  readonly #timeoutMs: number;
  readonly #methods: Methods;
  readonly #quirks: Quirks;
  readonly #label: string;
  readonly #retry: RetryPolicy;
  readonly #logPayloads: boolean;
  #nextId = 1;
  #hintedDeltas = false;

  /** `auth` supplies bearer tokens; omit it for agents using a static header or no authentication. */
  constructor(endpoint: Endpoint, auth: TokenProvider | undefined, opts: A2AClientOptions = {}) {
    // Credentials are only ever sent to this URL.
    assertSecureUrl(endpoint.url, 'A2A endpoint');
    this.endpoint = endpoint;
    this.#auth = auth;
    this.#headers = auth ? {} : { ...opts.headers };
    this.#fetch = opts.fetchFn ?? fetch;
    this.#timeoutMs = opts.requestTimeoutMs ?? 120_000;
    this.#methods = methodsFor(endpoint.version);
    this.#quirks = opts.quirks ?? {};
    this.#label = opts.label ?? endpoint.url;
    this.#retry = { ...DEFAULT_RETRY, ...opts.retry };
    this.#logPayloads = opts.logPayloads ?? false;
  }

  async sendMessage(msg: OutgoingMessage, routing: Routing = {}): Promise<SendResult> {
    return normaliseSendResult(
      await this.call(this.#methods.send, buildSendParams(this.endpoint.version, msg, 'poll'), routing),
    );
  }

  /**
   * Sends a message over the streaming method and follows the SSE response
   * until the task settles, the stream ends, or `timeoutMs` passes (in which
   * case the latest state is returned with `timedOut: true`).
   */
  async streamMessage(
    msg: OutgoingMessage,
    { timeoutMs, routing = {} }: { timeoutMs: number; routing?: Routing },
  ): Promise<AskResult> {
    return this.#streamCall(this.#methods.stream, buildSendParams(this.endpoint.version, msg, 'stream'), timeoutMs, routing);
  }

  /**
   * Re-attaches to a running task's stream (`SubscribeToTask`, v0.3
   * `tasks/resubscribe`): the first event is the current task, then updates
   * until it settles. Used after a dropped stream and to wait for a task.
   */
  async resubscribe(taskId: string, { timeoutMs, routing = {} }: { timeoutMs: number; routing?: Routing }): Promise<AskResult> {
    return this.#streamCall(this.#methods.subscribe, { id: taskId }, timeoutMs, routing);
  }

  async #streamCall(method: string, params: Record<string, unknown>, timeoutMs: number, routing: Routing): Promise<AskResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const acc = new StreamAccumulator(this.#quirks);
    try {
      const res = await this.#request(method, params, 'text/event-stream', controller.signal, routing);

      if (!res.headers.get('content-type')?.includes('text/event-stream') || !res.body) {
        // Server answered with a plain JSON-RPC response instead of a stream.
        acc.apply(await this.#readResult(res));
      } else {
        for await (const data of sseData(res.body, STREAM_LIMITS)) {
          const body = tryParse(data, this.endpoint.url);
          if (!body) continue;
          const error = rpcError(body);
          if (error) throw error;
          acc.apply(body.result);
          if (acc.done) break;
        }
        this.#hintAboutDeltas(acc);
      }
    } catch (err) {
      if (!controller.signal.aborted) throw err;
      const partial = acc.result(true);
      if (!partial) throw new Error(`No response from the agent within ${timeoutMs} ms`);
      return partial;
    } finally {
      clearTimeout(timer);
    }

    const result = acc.result();
    if (!result) throw new Error('The agent closed the stream without sending a task or message');
    return result;
  }

  /** `timeoutMs` shortens the request timeout, e.g. to a poll's remaining time. */
  async getTask(id: string, routing: Routing = {}, { timeoutMs }: { timeoutMs?: number } = {}): Promise<NormalisedTask> {
    return unwrapTask(await this.call(this.#methods.get, { id }, routing, timeoutMs));
  }

  /** `<endpoint>/.well-known/agent-card.json`: a card served next to the endpoint, behind the same sign-in. */
  get endpointCardUrl(): string {
    return `${this.endpoint.url.replace(/\/+$/, '')}/.well-known/agent-card.json`;
  }

  /**
   * Fetches the card served next to the endpoint (e.g. an `apiRoute` GET route,
   * where every call needs a token), with the agent's credentials. Same origin
   * as the endpoint by construction; redirects are refused.
   */
  async getEndpointCard(): Promise<unknown> {
    const url = this.endpointCardUrl;
    const signal = AbortSignal.timeout(this.#timeoutMs);
    const trace = currentTrace();
    const get = (credentials: Record<string, string>): Promise<Response> =>
      withRetries(
        () =>
          this.#fetch(url, {
            headers: { ...credentials, accept: 'application/json', ...(trace ? { traceparent: traceparent(trace) } : {}) },
            redirect: 'error',
            signal,
          }),
        { idempotent: true, signal, label: `${this.#label} agent card`, policy: this.#retry },
      );
    let res: Response;
    if (!this.#auth) res = await get(this.#headers);
    else {
      const token = await this.#auth.accessToken();
      res = await get({ authorization: `Bearer ${token}` });
      if (res.status === 401) {
        await res.body?.cancel();
        res = await get({ authorization: `Bearer ${(await this.#auth.renew(token)).accessToken}` });
      }
    }
    const text = await readTextLimited(res);
    if (!res.ok) throw new HttpError(url, res.status, text);
    return parseJson<unknown>(text, url);
  }

  /** The authenticated, extended agent card (A2A `GetExtendedAgentCard`). */
  async getExtendedCard(routing: Routing = {}): Promise<unknown> {
    return this.call(this.#methods.extendedCard, {}, routing);
  }

  async cancelTask(id: string, routing: Routing = {}): Promise<NormalisedTask> {
    return unwrapTask(await this.call(this.#methods.cancel, { id }, routing));
  }

  /** Sends one JSON-RPC request and returns its `result`. */
  async call(method: string, params: Record<string, unknown>, routing: Routing = {}, timeoutMs?: number): Promise<unknown> {
    const signal = AbortSignal.timeout(Math.min(this.#timeoutMs, timeoutMs ?? Infinity));
    const res = await this.#request(method, params, 'application/json', signal, routing);
    return this.#readResult(res);
  }

  /** Suggests the delta quirk once per client when a stream looks truncated. */
  #hintAboutDeltas(acc: StreamAccumulator): void {
    if (this.#hintedDeltas || !acc.suspectedDeltas || this.#quirks.streamDeltasWithoutAppend) return;
    this.#hintedDeltas = true;
    log(
      `${this.#label}: streamed chunks look like deltas sent with append: false, so answers may be truncated. ` +
        'If so, set "quirks": { "streamDeltasWithoutAppend": true } in its profile.',
    );
  }

  /** POSTs a JSON-RPC request; with OAuth, on 401 renews the token and retries once. */
  async #request(
    method: string,
    params: Record<string, unknown>,
    accept: string,
    signal: AbortSignal,
    routing: Routing,
  ): Promise<Response> {
    const target = this.#target(params, routing);
    if (this.#logPayloads) log(payloadLine(this.#label, method, target));
    // Reading or cancelling a task is safe to repeat; sending a message is retried only on 429.
    const idempotent = [this.#methods.get, this.#methods.cancel, this.#methods.extendedCard, this.#methods.subscribe].includes(method);
    const post = (credentials: Record<string, string>): Promise<Response> =>
      withRetries(() => this.#post(method, target, accept, signal, credentials), {
        idempotent,
        signal,
        label: `${this.#label} ${method}`,
        policy: this.#retry,
      });
    if (!this.#auth) return post(this.#headers);
    const token = await this.#auth.accessToken();
    const res = await post({ authorization: `Bearer ${token}` });
    if (res.status !== 401) return res;
    await res.body?.cancel();
    const renewed = (await this.#auth.renew(token)).accessToken;
    return post({ authorization: `Bearer ${renewed}` });
  }

  /** Resolves where a request goes and what routing travels with it. */
  #target(params: Record<string, unknown>, routing: Routing): { url: string; params: Record<string, unknown>; headers: Record<string, string> } {
    const url = routing.url ?? this.endpoint.url;
    // Credentials are bound to the endpoint: a tenant interface must be on the same origin.
    if (routing.url) {
      assertSecureUrl(routing.url, 'A2A tenant endpoint');
      if (!sameOrigin(routing.url, this.endpoint.url)) {
        throw new Error(`Refusing to send credentials to ${routing.url}: not on the origin of ${this.endpoint.url}`);
      }
    }
    const v1 = isV1(this.endpoint.version);
    const tenant = v1 ? (routing.tenant ?? this.endpoint.tenant) : undefined;
    const extensions = [...new Set(routing.extensions ?? [])];
    const header = v1 ? 'A2A-Extensions' : 'X-A2A-Extensions';
    return {
      url,
      params: tenant ? { ...params, tenant } : params,
      headers: extensions.length ? { [header]: extensions.join(', ') } : {},
    };
  }

  async #readResult(res: Response): Promise<unknown> {
    const text = await readTextLimited(res);
    const body = text ? tryParse(text, this.endpoint.url) : undefined;
    const error = body && rpcError(body);
    if (error) throw error;
    if (!res.ok) throw new HttpError(this.endpoint.url, res.status, text);
    if (!body || !('result' in body)) throw new Error(`Malformed JSON-RPC response from ${this.endpoint.url}`);
    return body.result;
  }

  #post(
    method: string,
    target: { url: string; params: Record<string, unknown>; headers: Record<string, string> },
    accept: string,
    signal: AbortSignal,
    credentials: Record<string, string>,
  ): Promise<Response> {
    const trace = currentTrace();
    return this.#fetch(target.url, {
      method: 'POST',
      headers: {
        ...target.headers,
        ...(trace ? { traceparent: traceparent(trace) } : {}),
        ...credentials,
        'content-type': 'application/json',
        accept,
        ...versionHeaders(this.endpoint.version),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: this.#nextId++, method, params: target.params }),
      // A redirect must never carry the bearer token or replay the request elsewhere.
      redirect: 'error',
      signal,
    });
  }
}

/** The URL without its query or fragment, which some gateways use for keys. */
function withoutQuery(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}${u.search || u.hash ? '?…' : ''}`;
  } catch {
    return '(unparseable URL)';
  }
}

/** At most this much of one logged request, so a large data part cannot flood the log. */
export const PAYLOAD_LOG_LIMIT = 64 * 1024;

/**
 * One log line for an outgoing request. Only the routing headers (extensions) are
 * included: credentials are added later, from a separate set, and never reach here.
 */
export function payloadLine(
  label: string,
  method: string,
  target: { url: string; params: Record<string, unknown>; headers: Record<string, string> },
): string {
  const json = JSON.stringify({ method, url: withoutQuery(target.url), headers: target.headers, params: target.params });
  const body = json.length > PAYLOAD_LOG_LIMIT ? `${json.slice(0, PAYLOAD_LOG_LIMIT)}… (${json.length - PAYLOAD_LOG_LIMIT} more characters)` : json;
  return `${label} request: ${body}`;
}

function tryParse(text: string, url: string): JsonRpcResponse | undefined {
  try {
    const body = parseJson<unknown>(text, url);
    return isObject(body) ? (body as JsonRpcResponse) : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------- Ask: stream or poll

export interface WaitOptions {
  timeoutMs: number;
  /** Where the conversation is routed; polls and follow-ups must use the same. */
  routing?: Routing;
  pollIntervalMs?: number;
  maxPollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** How long the last poll may run past the ask deadline. */
const POLL_GRACE_MS = 5_000;

/** Identifies one status of a task, to tell a stale snapshot from a new one (v1.1 adds `generation`). */
const statusSignature = (task: NormalisedTask): string =>
  JSON.stringify([task.state, task.statusTimestamp ?? '', task.statusText, task.generation ?? '']);

/**
 * Polls a task until it is terminal or needs input, backing off between polls.
 * `staleStatus` is a status signature that does not count as settled: the
 * interrupted status a continued task still showed before it was resumed.
 */
export async function pollTask(
  client: Pick<A2AClient, 'getTask'>,
  initial: NormalisedTask,
  opts: WaitOptions & { staleStatus?: string },
): Promise<AskResult> {
  const { sleep = defaultSleep, now = Date.now, maxPollIntervalMs = 5_000, staleStatus, routing = {} } = opts;
  const deadline = now() + opts.timeoutMs;
  let task = initial;
  let interval = opts.pollIntervalMs ?? 1_000;
  while (!isSettled(task.state) || statusSignature(task) === staleStatus) {
    const remaining = deadline - now();
    if (remaining <= 0) return { kind: 'task', task, timedOut: true };
    await sleep(Math.min(interval, remaining));
    // One poll may run briefly past the deadline, never for a whole request timeout.
    try {
      task = await client.getTask(task.id, routing, { timeoutMs: Math.max(deadline - now(), POLL_GRACE_MS) });
    } catch (err) {
      if ((err as Error).name === 'TimeoutError' && deadline - now() <= 0) return { kind: 'task', task, timedOut: true };
      throw err;
    }
    interval = Math.min(interval * 1.5, maxPollIntervalMs);
  }
  return { kind: 'task', task, timedOut: false };
}

/** Non-blocking send followed by polling. */
export async function sendAndWait(
  client: Pick<A2AClient, 'sendMessage' | 'getTask'>,
  msg: OutgoingMessage,
  opts: WaitOptions,
): Promise<AskResult> {
  const { now = Date.now } = opts;
  const deadline = now() + opts.timeoutMs;
  const first = await client.sendMessage(msg, opts.routing ?? {});
  if (first.kind === 'message') return first;
  // Answering an interrupted task: a non-blocking send may return the task as
  // it was, still asking its question. That snapshot is not the answer.
  const resumed = msg.taskId === first.task.id && INTERRUPTED_STATES.has(first.task.state);
  return pollTask(client, first.task, {
    ...opts,
    timeoutMs: deadline - now(),
    ...(resumed ? { staleStatus: statusSignature(first.task) } : {}),
  });
}

/**
 * Sends a message and waits for the answer. Streaming is preferred: it keeps
 * each exchange synchronous (Rovo allows only one asynchronous task per
 * context) and avoids proxies cutting long `message/send` calls. If the stream
 * drops before the task settles, the task is followed by polling instead.
 */
export async function ask(
  client: Pick<A2AClient, 'sendMessage' | 'streamMessage' | 'getTask'> & Partial<Pick<A2AClient, 'resubscribe'>>,
  msg: OutgoingMessage,
  opts: WaitOptions & { streaming: boolean },
): Promise<AskResult> {
  if (!opts.streaming) return sendAndWait(client, msg, opts);
  const { now = Date.now } = opts;
  const deadline = now() + opts.timeoutMs;
  const result = await client.streamMessage(msg, { timeoutMs: opts.timeoutMs, routing: opts.routing ?? {} });
  if (result.kind === 'message' || result.timedOut || isSettled(result.task.state)) return result;
  return followTask(client, result.task, { ...opts, timeoutMs: Math.max(0, deadline - now()) });
}

/** Re-attachments to a dropped stream before polling takes over. */
const MAX_RESUBSCRIBES = 2;

/**
 * Follows a task that has not settled until it does or `timeoutMs` passes.
 * For streaming agents the stream is re-attached (SubscribeToTask), so
 * incremental output keeps arriving; if that is unsupported or keeps
 * dropping, it polls. Agents without streaming are polled.
 */
export async function followTask(
  client: Pick<A2AClient, 'getTask'> & Partial<Pick<A2AClient, 'resubscribe'>>,
  task: NormalisedTask,
  opts: WaitOptions & { streaming: boolean },
): Promise<AskResult> {
  const { now = Date.now } = opts;
  const deadline = now() + opts.timeoutMs;
  let current = task;
  if (opts.streaming && client.resubscribe) {
    for (let attempt = 0; attempt < MAX_RESUBSCRIBES && !isSettled(current.state); attempt++) {
      const remaining = deadline - now();
      if (remaining <= 0) return { kind: 'task', task: current, timedOut: true };
      let next: AskResult;
      try {
        next = await client.resubscribe(current.id, { timeoutMs: remaining, routing: opts.routing ?? {} });
      } catch (err) {
        log(`Could not re-attach to task ${current.id}'s stream (${(err as Error).message}); polling instead`);
        break;
      }
      if (next.kind === 'message') return next;
      if (next.timedOut || isSettled(next.task.state)) return next;
      current = next.task;
    }
    if (isSettled(current.state)) return { kind: 'task', task: current, timedOut: false };
  }
  return pollTask(client, current, { ...opts, timeoutMs: Math.max(0, deadline - now()) });
}
