/** Small JSON-over-fetch helpers shared by the card, OAuth and A2A modules. */

export type FetchFn = typeof fetch;

const DEFAULT_TIMEOUT_MS = 30_000;

export class HttpError extends Error {
  readonly url: string;
  readonly status: number;
  readonly body: string;

  constructor(url: string, status: number, body: string) {
    super(`HTTP ${status} from ${url}${body ? `: ${body.slice(0, 500)}` : ''}`);
    this.name = 'HttpError';
    this.url = url;
    this.status = status;
    this.body = body;
  }
}

export function parseJson<T>(text: string, url: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Invalid JSON from ${url}: ${text.slice(0, 200)}`);
  }
}

async function readJson<T>(res: Response, url: string): Promise<T> {
  const text = await res.text();
  if (!res.ok) throw new HttpError(url, res.status, text);
  return parseJson<T>(text, url);
}

export async function getJson<T>(url: string, fetchFn: FetchFn = fetch): Promise<T> {
  const res = await fetchFn(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  return readJson<T>(res, url);
}

export async function postJson<T>(url: string, body: unknown, fetchFn: FetchFn = fetch): Promise<T> {
  const res = await fetchFn(url, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  return readJson<T>(res, url);
}

export async function postForm<T>(url: string, body: URLSearchParams, fetchFn: FetchFn = fetch): Promise<T> {
  const res = await fetchFn(url, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  return readJson<T>(res, url);
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
