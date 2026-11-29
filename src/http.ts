/** Small JSON-over-fetch helpers shared by the card, OAuth and A2A modules. */
import { DEFAULT_RETRY, withRetries, type RetryPolicy } from './retry.ts';
import { oneLine } from './text.ts';

export type FetchFn = typeof fetch;

const DEFAULT_TIMEOUT_MS = 30_000;
/** Upper bound for any single JSON response body (cards, metadata, tokens, JSON-RPC). */
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export class HttpError extends Error {
  readonly url: string;
  readonly status: number;
  readonly body: string;

  constructor(url: string, status: number, body: string) {
    // The body is remote text: one short line, without control characters.
    super(`HTTP ${status} from ${url}${body ? `: ${oneLine(body, 300)}` : ''}`);
    this.name = 'HttpError';
    this.url = url;
    this.status = status;
    this.body = body;
  }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Only HTTPS may carry credentials or OAuth metadata. Plain HTTP is accepted
 * for loopback hosts so local test agents keep working.
 */
export function assertSecureUrl(raw: string, what: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${what} is not a valid URL: ${raw}`);
  }
  const loopback = url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== 'https:' && !loopback) {
    throw new Error(`${what} must use https: ${raw}`);
  }
  if (url.username || url.password) throw new Error(`${what} must not embed credentials: ${raw}`);
  return url;
}

export function parseJson<T>(text: string, url: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Invalid JSON from ${url}: ${oneLine(text, 120)}`);
  }
}

/** Whether two URLs share scheme, host and port. */
export function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * Plain-HTTP loopback URLs exist for local test agents. A URL learned from
 * remote data may use one only when the URL it was learned from does too, so
 * an HTTPS agent cannot point credentials at a cleartext local port.
 */
export function assertNoDowngrade(url: string, source: string, what: string): void {
  if (new URL(url).protocol === 'http:' && new URL(source).protocol === 'https:') {
    throw new Error(`${what} must use https: ${url}`);
  }
}

/** Reads a response body as text, refusing to buffer more than `maxBytes`. */
export async function readTextLimited(res: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<string> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel();
    throw new Error(`Response from ${res.url || 'server'} is too large (${declared} bytes)`);
  }
  if (!res.body) return '';

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error(`Response from ${res.url || 'server'} exceeded ${maxBytes} bytes`);
    }
    text += decoder.decode(value, { stream: true });
  }
}

async function readJson<T>(res: Response, url: string): Promise<T> {
  const text = await readTextLimited(res);
  if (!res.ok) throw new HttpError(url, res.status, text);
  return parseJson<T>(text, url);
}

/** GET for public metadata. Redirects are followed (only to HTTPS) unless `redirect: 'error'`. */
export async function getJson<T>(
  url: string,
  fetchFn: FetchFn = fetch,
  { redirect, retry = DEFAULT_RETRY }: { redirect?: 'error'; retry?: RetryPolicy } = {},
): Promise<T> {
  assertSecureUrl(url, 'Metadata URL');
  const signal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
  // A GET is safe to repeat: retried on network errors, 429 and 502-504.
  const res = await withRetries(
    () => fetchFn(url, { headers: { accept: 'application/json' }, signal, ...(redirect ? { redirect } : {}) }),
    { idempotent: true, signal, label: url, policy: retry },
  );
  if (res.redirected && res.url) assertSecureUrl(res.url, 'Redirected metadata URL');
  return readJson<T>(res, url);
}

/**
 * POSTs never follow redirects: a 307/308 would replay the body (authorization
 * codes, refresh tokens) to wherever the redirect points.
 */
export async function postJson<T>(url: string, body: unknown, fetchFn: FetchFn = fetch): Promise<T> {
  assertSecureUrl(url, 'Endpoint');
  const res = await fetchFn(url, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  return readJson<T>(res, url);
}

export async function postForm<T>(url: string, body: URLSearchParams, fetchFn: FetchFn = fetch): Promise<T> {
  assertSecureUrl(url, 'Endpoint');
  const res = await fetchFn(url, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  return readJson<T>(res, url);
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
