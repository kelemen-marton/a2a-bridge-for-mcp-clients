/**
 * Retries with exponential backoff and full jitter, honouring Retry-After.
 *
 * Only requests that are safe to repeat are retried on network errors and
 * 502/503/504. Every request may be retried on 429, which tells the client
 * the server did not process it. A retry never outlives the request's abort
 * signal (its timeout).
 */
import { log } from './log.ts';

export interface RetryPolicy {
  /** Total attempts, including the first. */
  attempts: number;
  /** First backoff step; doubles each retry. */
  baseMs: number;
  /** Upper bound for one wait (Retry-After included). */
  maxMs: number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  random: () => number;
}

const RETRY_STATUSES = new Set([429, 502, 503, 504]);

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export const DEFAULT_RETRY: RetryPolicy = {
  attempts: 3,
  baseMs: 500,
  maxMs: 10_000,
  sleep: abortableSleep,
  random: Math.random,
};

/** Retry-After as milliseconds: delta-seconds or an HTTP date. */
export function retryAfterMs(header: string | null, now = Date.now()): number | undefined {
  if (!header) return undefined;
  if (/^\d+$/.test(header.trim())) return Number(header.trim()) * 1000;
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/** The wait before retry number `retry` (1-based): Retry-After if given, else full-jitter backoff. */
export function backoffMs(retry: number, retryAfter: number | undefined, policy: RetryPolicy): number {
  if (retryAfter !== undefined) return retryAfter;
  return Math.round(policy.random() * Math.min(policy.maxMs, policy.baseMs * 2 ** (retry - 1)));
}

/** A failure before any response: connection refused/reset, DNS. Timeouts and aborts are not retried. */
function isNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return false;
  // undici reports connection failures as TypeError('fetch failed', { cause }).
  return err.name === 'TypeError';
}

/**
 * Runs `send` until it yields a response that should not be retried, or the
 * attempts run out (then the last response or error is returned/thrown).
 */
export async function withRetries(
  send: () => Promise<Response>,
  { idempotent, signal, label, policy = DEFAULT_RETRY }: { idempotent: boolean; signal: AbortSignal; label: string; policy?: RetryPolicy },
): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    let res: Response | undefined;
    let error: unknown;
    try {
      res = await send();
    } catch (err) {
      error = err;
    }
    const last = attempt >= policy.attempts || signal.aborted;
    const retryable = res ? RETRY_STATUSES.has(res.status) && (idempotent || res.status === 429) : idempotent && isNetworkError(error);
    if (last || !retryable) {
      if (res) return res;
      throw error;
    }
    const retryAfter = res ? retryAfterMs(res.headers.get('retry-after')) : undefined;
    // A server asking for longer than we'd wait gets its answer as is.
    if (retryAfter !== undefined && retryAfter > policy.maxMs) {
      if (res) return res;
      throw error;
    }
    const wait = backoffMs(attempt, retryAfter, policy);
    log(`${label}: ${res ? `HTTP ${res.status}` : 'network error'}, retrying in ${(wait / 1000).toFixed(1)} s (attempt ${attempt + 1} of ${policy.attempts})`);
    try {
      await policy.sleep(wait, signal);
    } catch {
      // Timed out while waiting: report what we have.
      if (res) return res;
      throw error;
    }
    await res?.body?.cancel().catch(() => {});
  }
}
