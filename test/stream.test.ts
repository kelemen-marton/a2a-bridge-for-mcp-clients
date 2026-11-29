import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  A2AClient,
  answerText,
  ask,
  buildSendParams,
  JsonRpcError,
  normaliseTask,
  StreamAccumulator,
  type AskResult,
  type NormalisedTask,
} from '../src/a2a.ts';
import { sseData } from '../src/sse.ts';

/**
 * A byte stream that delivers `chunks` one by one. With `hang` it never closes;
 * like a real fetch body it errors when `signal` aborts.
 */
function streamOf(chunks: string[], { hang = false, signal }: { hang?: boolean; signal?: AbortSignal } = {}): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let i = 0;
  return new ReadableStream({
    start(controller) {
      signal?.addEventListener('abort', () => controller.error(signal.reason));
    },
    pull(controller) {
      if (i < chunks.length) controller.enqueue(encoder.encode(chunks[i++]));
      else if (!hang) controller.close();
      else return new Promise(() => {}); // never resolves: simulates a stalled connection
    },
  });
}

async function collect(chunks: string[]): Promise<string[]> {
  const events: string[] = [];
  for await (const data of sseData(streamOf(chunks))) events.push(data);
  return events;
}

describe('sseData', () => {
  it('splits events on blank lines, across chunk boundaries', async () => {
    assert.deepEqual(await collect(['data: {"a"', ':1}\n\nda', 'ta: two\n\n']), ['{"a":1}', 'two']);
  });

  it('handles CRLF, comments, other fields and multi-line data', async () => {
    assert.deepEqual(
      await collect([': keep-alive\r\n\r\nevent: message\r\nid: 7\r\ndata: line1\r\ndata:line2\r\n\r\n']),
      ['line1\nline2'],
    );
  });

  it('flushes a final event without a trailing blank line', async () => {
    assert.deepEqual(await collect(['data: one\n\ndata: last']), ['one', 'last']);
  });

  it('ignores events with no data', async () => {
    assert.deepEqual(await collect(['event: ping\n\n\n\n']), []);
  });
});

const sse = (...results: unknown[]): string =>
  results.map((result) => `data: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result })}\n\n`).join('');

describe('StreamAccumulator', () => {
  it('folds a v0.3 task, status updates and appended artifact chunks', () => {
    const acc = new StreamAccumulator();
    acc.apply({ kind: 'task', id: 't1', contextId: 'c1', status: { state: 'submitted' } });
    acc.apply({ kind: 'status-update', taskId: 't1', contextId: 'c1', status: { state: 'working' }, final: false });
    assert.equal(acc.done, false);
    acc.apply({ kind: 'artifact-update', taskId: 't1', artifact: { artifactId: 'a', parts: [{ kind: 'text', text: 'Hel' }] } });
    acc.apply({ kind: 'artifact-update', taskId: 't1', append: true, artifact: { artifactId: 'a', parts: [{ kind: 'text', text: 'lo' }] } });
    acc.apply({ kind: 'artifact-update', taskId: 't1', artifact: { artifactId: 'b', parts: [{ kind: 'text', text: 'World' }] } });
    acc.apply({ kind: 'status-update', taskId: 't1', status: { state: 'completed' }, final: true });
    assert.equal(acc.done, true);

    const result = acc.result();
    assert.equal(result?.kind, 'task');
    const task = (result as Extract<AskResult, { kind: 'task' }>).task;
    assert.equal(task.id, 't1');
    assert.equal(task.contextId, 'c1');
    assert.equal(task.state, 'completed');
    assert.equal(task.artifactText, 'Hello\n\nWorld');
  });

  it("joins Rovo's open-artifact deltas sent with append: false when the quirk is on", () => {
    // Shape captured from https://a2a.atlassian.com/v1/rovo on 2026-11-28.
    const acc = new StreamAccumulator({ streamDeltasWithoutAppend: true });
    for (const [i, word] of ['alpha', ' beta', ' gamma', ' delta'].entries()) {
      acc.apply({
        kind: 'artifact-update',
        taskId: 't',
        contextId: 'c',
        append: false,
        lastChunk: false,
        artifact: { artifactId: 'a', parts: [{ text: word, kind: 'text' }] },
      });
      assert.equal(acc.done, false, `after chunk ${i}`);
    }
    acc.apply({ kind: 'status-update', taskId: 't', contextId: 'c', final: true, status: { state: 'completed' } });
    const { task } = acc.result() as Extract<AskResult, { kind: 'task' }>;
    assert.equal(task.artifactText, 'alpha beta gamma delta');
    assert.equal(task.state, 'completed');
    assert.equal(acc.suspectedDeltas, false);
  });

  it('follows the spec by default: append: false replaces, and the pattern is only reported', () => {
    const acc = new StreamAccumulator();
    for (const [i, word] of ['alpha', ' beta', ' gamma', ' delta'].entries()) {
      acc.apply({
        kind: 'artifact-update',
        taskId: 't',
        contextId: 'c',
        append: false,
        lastChunk: false,
        artifact: { artifactId: 'a', parts: [{ text: word, kind: 'text' }] },
      });
      assert.equal(acc.done, false, `after chunk ${i}`);
    }
    const { task } = acc.result() as Extract<AskResult, { kind: 'task' }>;
    assert.equal(task.artifactText, ' delta');
    assert.equal(acc.suspectedDeltas, true);
  });

  it('treats omitted lastChunk (v1.0 protobuf JSON) as an open artifact', () => {
    // v1.0 encodes `append: false` and `lastChunk: false` by leaving the fields out.
    const words = ['one', ' two', ' three', ' four'];
    const quirk = new StreamAccumulator({ streamDeltasWithoutAppend: true });
    const spec = new StreamAccumulator();
    for (const acc of [quirk, spec]) {
      acc.apply({ task: { id: 't', contextId: 'c', status: { state: 'TASK_STATE_WORKING' } } });
      for (const w of words) acc.apply({ artifactUpdate: { taskId: 't', artifact: { artifactId: 'a', parts: [{ text: w }] } } });
      acc.apply({ statusUpdate: { taskId: 't', status: { state: 'TASK_STATE_COMPLETED' } } });
    }
    assert.equal((quirk.result() as Extract<AskResult, { kind: 'task' }>).task.artifactText, 'one two three four');
    assert.equal((spec.result() as Extract<AskResult, { kind: 'task' }>).task.artifactText, ' four');
    assert.equal(spec.suspectedDeltas, true);
  });

  it("does not stop at a continued task's stale snapshot", () => {
    // Answering an input-required task: the stream opens with the old snapshot.
    const acc = new StreamAccumulator();
    acc.apply({
      task: {
        id: 't',
        contextId: 'c',
        status: { state: 'TASK_STATE_INPUT_REQUIRED', message: { role: 'ROLE_AGENT', parts: [{ text: 'Which project?' }] } },
      },
    });
    assert.equal(acc.done, false, 'the previous turn is not the answer');
    acc.apply({ statusUpdate: { taskId: 't', status: { state: 'TASK_STATE_WORKING' } } });
    assert.equal(acc.done, false);
    acc.apply({ artifactUpdate: { taskId: 't', lastChunk: true, artifact: { artifactId: 'a', parts: [{ text: 'Done for DEMO' }] } } });
    acc.apply({ statusUpdate: { taskId: 't', status: { state: 'TASK_STATE_COMPLETED' } } });
    assert.equal(acc.done, true);
    const { task } = acc.result() as Extract<AskResult, { kind: 'task' }>;
    assert.equal(task.state, 'completed');
    assert.equal(task.statusText, '', 'the old question no longer shows');
    assert.equal(answerText(task), 'Done for DEMO');
  });

  it('keeps reading after a settled snapshot until the stream ends', () => {
    const acc = new StreamAccumulator();
    acc.apply({ kind: 'task', id: 't', status: { state: 'completed' }, artifacts: [{ parts: [{ kind: 'text', text: 'done' }] }] });
    assert.equal(acc.done, false);
    assert.equal(answerText((acc.result() as Extract<AskResult, { kind: 'task' }>).task), 'done');
  });

  it('does not suspect deltas for spec-compliant replacements', () => {
    const acc = new StreamAccumulator();
    for (const text of ['draft A', 'final version B']) {
      acc.apply({ kind: 'artifact-update', taskId: 't', lastChunk: false, artifact: { artifactId: 'a', parts: [{ kind: 'text', text }] } });
    }
    const { task } = acc.result() as Extract<AskResult, { kind: 'task' }>;
    assert.equal(task.artifactText, 'final version B');
    assert.equal(acc.suspectedDeltas, false);
  });

  it('replaces an open artifact when the chunk is a cumulative snapshot, even with the quirk', () => {
    const acc = new StreamAccumulator({ streamDeltasWithoutAppend: true });
    for (const text of ['Hel', 'Hello', 'Hello world']) {
      acc.apply({ kind: 'artifact-update', taskId: 't', lastChunk: false, artifact: { artifactId: 'a', parts: [{ kind: 'text', text }] } });
    }
    assert.equal((acc.result() as Extract<AskResult, { kind: 'task' }>).task.artifactText, 'Hello world');
  });

  it('starts over after a closed artifact is sent again', () => {
    const acc = new StreamAccumulator();
    acc.apply({ kind: 'artifact-update', taskId: 't', lastChunk: true, artifact: { artifactId: 'a', parts: [{ kind: 'text', text: 'v1' }] } });
    acc.apply({ kind: 'artifact-update', taskId: 't', lastChunk: true, artifact: { artifactId: 'a', parts: [{ kind: 'text', text: 'v2' }] } });
    assert.equal((acc.result() as Extract<AskResult, { kind: 'task' }>).task.artifactText, 'v2');
  });

  it('replaces a non-appended artifact chunk', () => {
    const acc = new StreamAccumulator();
    acc.apply({ kind: 'artifact-update', taskId: 't', artifact: { artifactId: 'a', parts: [{ kind: 'text', text: 'draft' }] } });
    acc.apply({ kind: 'artifact-update', taskId: 't', artifact: { artifactId: 'a', parts: [{ kind: 'text', text: 'final' }] } });
    const result = acc.result() as Extract<AskResult, { kind: 'task' }>;
    assert.equal(result.task.artifactText, 'final');
    assert.equal(result.task.state, 'unknown');
  });

  it('understands v1.0 wrapped events', () => {
    const acc = new StreamAccumulator();
    acc.apply({ task: { id: 't9', contextId: 'c9', status: { state: 'TASK_STATE_SUBMITTED' } } });
    acc.apply({ artifactUpdate: { taskId: 't9', artifact: { artifactId: 'x', parts: [{ text: 'answer' }] } } });
    acc.apply({
      statusUpdate: {
        taskId: 't9',
        status: { state: 'TASK_STATE_INPUT_REQUIRED', message: { role: 'ROLE_AGENT', parts: [{ text: 'Which project?' }] } },
      },
    });
    assert.equal(acc.done, true);
    const { task } = acc.result() as Extract<AskResult, { kind: 'task' }>;
    assert.equal(task.state, 'input-required');
    assert.equal(task.statusText, 'Which project?');
    assert.equal(task.artifactText, 'answer');
  });

  it('keeps streamed artifacts when a later task snapshot omits them', () => {
    const acc = new StreamAccumulator();
    acc.apply({ kind: 'artifact-update', taskId: 't', artifact: { artifactId: 'a', parts: [{ kind: 'text', text: 'kept' }] } });
    acc.apply({ kind: 'task', id: 't', status: { state: 'completed' } });
    assert.equal((acc.result() as Extract<AskResult, { kind: 'task' }>).task.artifactText, 'kept');
  });

  it('returns a direct message', () => {
    const acc = new StreamAccumulator();
    acc.apply({ kind: 'message', role: 'agent', contextId: 'c', parts: [{ kind: 'text', text: 'hi' }] });
    assert.equal(acc.done, true);
    assert.deepEqual(acc.result(), { kind: 'message', message: { role: 'agent', text: 'hi', contextId: 'c', taskId: undefined } });
  });

  it('has no result before anything arrives', () => {
    assert.equal(new StreamAccumulator().result(), undefined);
  });
});

describe('buildSendParams for streaming', () => {
  it('omits the non-blocking switches', () => {
    const v03 = buildSendParams('0.3', { text: 'x', messageId: 'm' }, 'stream') as { configuration: Record<string, unknown> };
    assert.equal('blocking' in v03.configuration, false);
    const v1 = buildSendParams('1.0', { text: 'x', messageId: 'm' }, 'stream') as { configuration: Record<string, unknown> };
    assert.equal('returnImmediately' in v1.configuration, false);
  });
});

interface Call {
  headers: Headers;
  body: { method: string; params: { message: { contextId?: string } } };
}

type Reply = Response | ((signal: AbortSignal | undefined) => Response);

function fetchReturning(...responses: Reply[]): { fetchFn: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls.push({ headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    const reply = responses.shift();
    if (!reply) throw new Error('unexpected request');
    return typeof reply === 'function' ? reply(init?.signal ?? undefined) : reply;
  }) as typeof fetch;
  return { fetchFn, calls };
}

const eventStream = (body: string | ReadableStream<Uint8Array>): Response =>
  new Response(typeof body === 'string' ? streamOf([body]) : body, { headers: { 'content-type': 'text/event-stream' } });

const auth = { accessToken: async () => 'tok', renew: async () => ({ accessToken: 'tok2' }) };

describe('A2AClient.streamMessage', () => {
  it('posts message/stream with an SSE accept header and follows events', async () => {
    const { fetchFn, calls } = fetchReturning(
      eventStream(
        sse(
          { kind: 'task', id: 't', contextId: 'c', status: { state: 'submitted' } },
          { kind: 'artifact-update', taskId: 't', artifact: { artifactId: 'a', parts: [{ kind: 'text', text: 'Answer' }] } },
          { kind: 'status-update', taskId: 't', status: { state: 'completed' }, final: true },
        ),
      ),
    );
    const client = new A2AClient({ url: 'https://a2a', version: '0.3' }, auth, { fetchFn });
    const result = await client.streamMessage({ text: 'q', contextId: 'c' }, { timeoutMs: 5_000 });
    assert.equal(calls[0]?.body.method, 'message/stream');
    assert.equal(calls[0]?.body.params.message.contextId, 'c');
    assert.equal(calls[0]?.headers.get('accept'), 'text/event-stream');
    assert.equal(result.kind === 'task' && answerText(result.task), 'Answer');
    assert.equal(result.kind === 'task' && result.timedOut, false);
  });

  it('uses SendStreamingMessage for v1.0', async () => {
    const { fetchFn, calls } = fetchReturning(eventStream(sse({ message: { role: 'ROLE_AGENT', parts: [{ text: 'hey' }] } })));
    const client = new A2AClient({ url: 'https://a2a', version: '1.0' }, auth, { fetchFn });
    const result = await client.streamMessage({ text: 'q' }, { timeoutMs: 5_000 });
    assert.equal(calls[0]?.body.method, 'SendStreamingMessage');
    assert.equal(calls[0]?.headers.get('a2a-version'), '1.0');
    assert.equal(result.kind === 'message' && result.message.text, 'hey');
  });

  it('accepts a plain JSON response instead of a stream', async () => {
    const { fetchFn } = fetchReturning(
      Response.json({ jsonrpc: '2.0', id: 1, result: { kind: 'task', id: 't', status: { state: 'completed' } } }),
    );
    const client = new A2AClient({ url: 'https://a2a', version: '0.3' }, auth, { fetchFn });
    const result = await client.streamMessage({ text: 'q' }, { timeoutMs: 5_000 });
    assert.equal(result.kind === 'task' && result.task.state, 'completed');
  });

  it('throws JSON-RPC errors sent as stream events or as JSON', async () => {
    const error = { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Only one asynchronous A2A task' } };
    for (const res of [eventStream(`data: ${JSON.stringify(error)}\n\n`), Response.json(error, { status: 400 })]) {
      const client = new A2AClient({ url: 'https://a2a', version: '0.3' }, auth, { fetchFn: fetchReturning(res).fetchFn });
      await assert.rejects(client.streamMessage({ text: 'q' }, { timeoutMs: 5_000 }), (e: unknown) => e instanceof JsonRpcError && e.code === -32602);
    }
  });

  it('returns the partial task with timedOut when the stream stalls', async () => {
    const stalled = (signal: AbortSignal | undefined) =>
      eventStream(streamOf([sse({ kind: 'task', id: 't', status: { state: 'working' } })], { hang: true, signal }));
    const client = new A2AClient({ url: 'https://a2a', version: '0.3' }, auth, { fetchFn: fetchReturning(stalled).fetchFn });
    const result = await client.streamMessage({ text: 'q' }, { timeoutMs: 50 });
    assert.equal(result.kind === 'task' && result.timedOut, true);
    assert.equal(result.kind === 'task' && result.task.state, 'working');
  });

  it('fails clearly when the stream closes empty', async () => {
    const client = new A2AClient({ url: 'https://a2a', version: '0.3' }, auth, { fetchFn: fetchReturning(eventStream('')).fetchFn });
    await assert.rejects(client.streamMessage({ text: 'q' }, { timeoutMs: 5_000 }), /closed the stream/);
  });
});

describe('ask', () => {
  const task = (state: string, text = ''): NormalisedTask =>
    normaliseTask({ id: 't', status: { state }, artifacts: text ? [{ parts: [{ text }] }] : [] });

  function fake(streamed: AskResult, polls: NormalisedTask[]) {
    const used = { send: 0, stream: 0, get: 0 };
    return {
      used,
      sendMessage: async () => (used.send++, { kind: 'task' as const, task: task('working') }),
      streamMessage: async () => (used.stream++, streamed),
      getTask: async () => {
        used.get++;
        const next = polls.shift();
        if (!next) throw new Error('polled too often');
        return next;
      },
    };
  }

  const clock = () => {
    let t = 0;
    return { now: () => t, sleep: async (ms: number) => void (t += ms) };
  };

  it('returns a settled streamed result without polling', async () => {
    const client = fake({ kind: 'task', task: task('completed', 'done'), timedOut: false }, []);
    const result = await ask(client, { text: 'q' }, { timeoutMs: 10_000, streaming: true, ...clock() });
    assert.equal(result.kind === 'task' && answerText(result.task), 'done');
    assert.deepEqual(client.used, { send: 0, stream: 1, get: 0 });
  });

  it('polls when the stream ends before the task settles', async () => {
    const client = fake({ kind: 'task', task: task('working'), timedOut: false }, [task('completed', 'late answer')]);
    const result = await ask(client, { text: 'q' }, { timeoutMs: 10_000, streaming: true, ...clock() });
    assert.equal(result.kind === 'task' && answerText(result.task), 'late answer');
    assert.deepEqual(client.used, { send: 0, stream: 1, get: 1 });
  });

  it('does not poll after a stream timeout', async () => {
    const client = fake({ kind: 'task', task: task('working'), timedOut: true }, []);
    const result = await ask(client, { text: 'q' }, { timeoutMs: 10_000, streaming: true, ...clock() });
    assert.equal(result.kind === 'task' && result.timedOut, true);
    assert.equal(client.used.get, 0);
  });

  it('uses send-and-poll when streaming is unavailable', async () => {
    const client = fake({ kind: 'task', task: task('completed'), timedOut: false }, [task('completed', 'polled')]);
    const result = await ask(client, { text: 'q' }, { timeoutMs: 10_000, streaming: false, ...clock() });
    assert.equal(result.kind === 'task' && answerText(result.task), 'polled');
    assert.deepEqual(client.used, { send: 1, stream: 0, get: 1 });
  });
});
