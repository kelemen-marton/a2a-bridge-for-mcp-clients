/**
 * W3C Trace Context (https://www.w3.org/TR/trace-context/). Each tool call
 * runs in one trace; every A2A request it makes carries a `traceparent` with
 * that trace id and a fresh span id, so agent-side logs can be correlated
 * with the answer's `trace:` line. A `traceparent` the MCP client sends in
 * the request's `_meta` is continued instead of starting a new trace.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';

export interface Trace {
  traceId: string;
  /** Trace flags, e.g. `01` (sampled). */
  flags: string;
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ALL_ZERO = /^0+$/;
const storage = new AsyncLocalStorage<Trace>();

/** Parses a version-00 traceparent; invalid ones (all-zero ids included) are ignored. */
export function parseTraceparent(header: unknown): Trace | undefined {
  if (typeof header !== 'string') return undefined;
  const match = TRACEPARENT.exec(header.trim());
  if (!match || ALL_ZERO.test(match[1]!) || ALL_ZERO.test(match[2]!)) return undefined;
  return { traceId: match[1]!, flags: match[3]! };
}

export function newTrace(): Trace {
  return { traceId: randomBytes(16).toString('hex'), flags: '01' };
}

/** A traceparent for one outgoing request: the current trace, a new span id. */
export function traceparent(trace: Trace): string {
  return `00-${trace.traceId}-${randomBytes(8).toString('hex')}-${trace.flags}`;
}

export function currentTrace(): Trace | undefined {
  return storage.getStore();
}

/** Runs `fn` in the trace from the MCP request's `_meta.traceparent`, or a new one. */
export function inTrace<T>(meta: Record<string, unknown> | undefined, fn: () => T): T {
  return storage.run(parseTraceparent(meta?.['traceparent']) ?? newTrace(), fn);
}
