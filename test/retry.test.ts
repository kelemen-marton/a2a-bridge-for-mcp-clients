import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import { A2AClient } from '../src/a2a.ts';
import { getJson } from '../src/http.ts';
import { backoffMs, DEFAULT_RETRY, retryAfterMs, withRetries, type RetryPolicy } from '../src/retry.ts';

mock.method(console, 'error', () => {});
const waits: number[] = [];
const fast: RetryPolicy = { ...DEFAULT_RETRY, sleep: async (ms) => void waits.push(ms), random: () => 1 };
const signal = () => AbortSignal.timeout(10_000);

/** Responses (or thrown errors) in order; records how many requests were made. */
function scripted(...steps: Array<number | Error | [number, Record<string, string>]>) {
  let calls = 0;
  const send = async (): Promise<Response> => {
    const step = steps[Math.min(calls++, steps.length - 1)]!;
    if (step instanceof Error) throw step;
    const [status, headers] = Array.isArray(step) ? step : [step, {}];
    return Response.json({ jsonrpc: '2.0', id: 1, result: { id: 't', status: { state: 'completed' } } }, { status, headers });
  };
  return { send, calls: () => calls };
}

describe('Retry-After and backoff', () => {
  it('reads delta-seconds and HTTP dates', () => {
    assert.equal(retryAfterMs('3'), 3_000);
    assert.equal(retryAfterMs(new Date(10_000).toUTCString(), 4_000), 6_000);
    assert.equal(retryAfterMs('soon'), undefined);
    assert.equal(retryAfterMs(null), undefined);
  });

  it('doubles the backoff with full jitter, capped', () => {
    assert.deepEqual([1, 2, 3, 10].map((n) => backoffMs(n, undefined, fast)), [500, 1_000, 2_000, 10_000]);
    assert.equal(backoffMs(1, undefined, { ...fast, random: () => 0.5 }), 250);
    assert.equal(backoffMs(1, 4_000, fast), 4_000);
  });
});

describe('withRetries', () => {
  it('retries safe requests on network errors and 5xx, then succeeds', async () => {
    waits.length = 0;
    const reset = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
    const s = scripted(reset, 503, 200);
    const res = await withRetries(s.send, { idempotent: true, signal: signal(), label: 't', policy: fast });
    assert.equal(res.status, 200);
    assert.equal(s.calls(), 3);
    assert.deepEqual(waits, [500, 1_000]);
  });

  it('never repeats a message send except on 429', async () => {
    const reset = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    for (const step of [503, 502, reset]) {
      const s = scripted(step, 200);
      const outcome = await withRetries(s.send, { idempotent: false, signal: signal(), label: 't', policy: fast }).then(
        (r) => r.status,
        () => 'threw',
      );
      assert.notEqual(outcome, 200);
      assert.equal(s.calls(), 1);
    }
    const s = scripted([429, { 'retry-after': '2' }], 200);
    waits.length = 0;
    assert.equal((await withRetries(s.send, { idempotent: false, signal: signal(), label: 't', policy: fast })).status, 200);
    assert.deepEqual(waits, [2_000]);
  });

  it('gives up after the last attempt, on a too-long Retry-After, and on timeouts', async () => {
    const exhausted = scripted(503);
    assert.equal((await withRetries(exhausted.send, { idempotent: true, signal: signal(), label: 't', policy: fast })).status, 503);
    assert.equal(exhausted.calls(), 3);

    const tooLong = scripted([429, { 'retry-after': '3600' }], 200);
    assert.equal((await withRetries(tooLong.send, { idempotent: true, signal: signal(), label: 't', policy: fast })).status, 429);
    assert.equal(tooLong.calls(), 1);

    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    const timedOut = scripted(timeout, 200);
    await assert.rejects(withRetries(timedOut.send, { idempotent: true, signal: signal(), label: 't', policy: fast }), /timed out/);
    assert.equal(timedOut.calls(), 1);

    const aborting: RetryPolicy = { ...fast, sleep: async () => Promise.reject(new Error('aborted')) };
    const waiting = scripted(503, 200);
    assert.equal((await withRetries(waiting.send, { idempotent: true, signal: signal(), label: 't', policy: aborting })).status, 503);
  });
});

describe('retries in the clients', () => {
  it('retries GetTask but not SendMessage on 503', async () => {
    const s = scripted(503, 200);
    const fetchFn = (async () => s.send()) as typeof fetch;
    const client = new A2AClient({ url: 'https://a.example/a2a', version: '1.0' }, undefined, { fetchFn, retry: fast });
    assert.equal((await client.getTask('t')).state, 'completed');
    assert.equal(s.calls(), 2);

    const t = scripted(503, 200);
    const sendClient = new A2AClient({ url: 'https://a.example/a2a', version: '1.0' }, undefined, { fetchFn: (async () => t.send()) as typeof fetch, retry: fast });
    await assert.rejects(sendClient.sendMessage({ text: 'hi' }), /HTTP 503/);
    assert.equal(t.calls(), 1);
  });

  it('retries metadata GETs', async () => {
    const s = scripted(502, 200);
    const body = await getJson<{ result: unknown }>('https://a.example/card', (async () => s.send()) as typeof fetch, { retry: fast });
    assert.ok(body.result);
    assert.equal(s.calls(), 2);
  });
});
