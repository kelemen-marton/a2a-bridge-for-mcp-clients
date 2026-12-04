import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  A2AClient,
  answerText,
  buildSendParams,
  JsonRpcError,
  methodsFor,
  normaliseRole,
  normaliseSendResult,
  normaliseState,
  normaliseTask,
  sendAndWait,
  type NormalisedTask,
  type SendResult,
} from '../src/a2a.ts';
import { HttpError } from '../src/http.ts';

describe('version selection', () => {
  it('uses slash-style methods for v0.3 and PascalCase for v1.0', () => {
    assert.deepEqual(methodsFor('0.3'), {
      send: 'message/send',
      stream: 'message/stream',
      get: 'tasks/get',
      cancel: 'tasks/cancel',
      extendedCard: 'agent/getAuthenticatedExtendedCard',
      subscribe: 'tasks/resubscribe',
    });
    assert.deepEqual(methodsFor('1.0'), {
      send: 'SendMessage',
      stream: 'SendStreamingMessage',
      get: 'GetTask',
      cancel: 'CancelTask',
      extendedCard: 'GetExtendedAgentCard',
      subscribe: 'SubscribeToTask',
    });
  });

  it('builds a v0.3 message/send request', () => {
    const params = buildSendParams('0.3', { text: 'hi', contextId: 'c1', messageId: 'm1' });
    assert.deepEqual(params, {
      message: { kind: 'message', messageId: 'm1', role: 'user', parts: [{ kind: 'text', text: 'hi' }], contextId: 'c1' },
      configuration: { acceptedOutputModes: ['text/plain', 'text/markdown', 'application/json'], blocking: false },
    });
  });

  it('builds a v1.0 SendMessage request', () => {
    const params = buildSendParams('1.0', { text: 'hi', contextId: 'c1', taskId: 't1', messageId: 'm1' });
    assert.deepEqual(params, {
      message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'hi' }], contextId: 'c1', taskId: 't1' },
      configuration: { acceptedOutputModes: ['text/plain', 'text/markdown', 'application/json'], returnImmediately: true },
    });
  });

  it('generates a message id when none is given', () => {
    const { message } = buildSendParams('0.3', { text: 'x' }) as { message: { messageId: string } };
    assert.match(message.messageId, /^[0-9a-f-]{36}$/);
  });
});

describe('enum normalisation', () => {
  it('maps v0.3, v1.0 and numeric task states to one form', () => {
    assert.equal(normaliseState('input-required'), 'input-required');
    assert.equal(normaliseState('TASK_STATE_INPUT_REQUIRED'), 'input-required');
    assert.equal(normaliseState('TASK_STATE_COMPLETED'), 'completed');
    assert.equal(normaliseState('auth-required'), 'auth-required');
    assert.equal(normaliseState(8), 'auth-required');
    assert.equal(normaliseState(3), 'completed');
    assert.equal(normaliseState('cancelled'), 'canceled');
    assert.equal(normaliseState('TASK_STATE_UNSPECIFIED'), 'unknown');
    assert.equal(normaliseState(undefined), 'unknown');
    assert.equal(normaliseState('bogus'), 'unknown');
  });

  it('maps roles', () => {
    assert.equal(normaliseRole('agent'), 'agent');
    assert.equal(normaliseRole('ROLE_AGENT'), 'agent');
    assert.equal(normaliseRole('ROLE_USER'), 'user');
    assert.equal(normaliseRole(2), 'agent');
    assert.equal(normaliseRole('system'), 'unknown');
  });
});

const V03_TASK = {
  kind: 'task',
  id: 't1',
  contextId: 'c1',
  status: {
    state: 'completed',
    message: { kind: 'message', role: 'agent', messageId: 'm2', parts: [{ kind: 'text', text: 'Done.' }] },
  },
  artifacts: [
    { artifactId: 'a1', parts: [{ kind: 'text', text: 'Answer line 1\n' }, { kind: 'text', text: 'Answer line 2' }] },
    { artifactId: 'a2', parts: [{ kind: 'data', data: { key: 'PROJ-1' } }] },
    { artifactId: 'a3', parts: [{ kind: 'file', file: { name: 'r.pdf', uri: 'https://x/r.pdf' } }] },
  ],
  history: [
    { kind: 'message', role: 'user', messageId: 'm1', parts: [{ kind: 'text', text: 'Q' }] },
  ],
};

const V1_TASK = {
  id: 't9',
  contextId: 'c9',
  status: { state: 'TASK_STATE_INPUT_REQUIRED', message: { role: 'ROLE_AGENT', messageId: 'm', parts: [{ text: 'Which project?' }] } },
  history: [
    { role: 'ROLE_USER', parts: [{ text: 'Create an issue' }] },
    { role: 'ROLE_AGENT', parts: [{ url: 'https://x/f.png', filename: 'f.png', mediaType: 'image/png' }] },
  ],
};

describe('response normalisation', () => {
  it('indents data parts only when small and shallow, and leaves out data nested too deeply', () => {
    // JSON.parse takes any depth, but JSON.stringify recurses: this must not overflow the stack.
    const deep = JSON.parse(`${'['.repeat(100_000)}${']'.repeat(100_000)}`) as unknown;
    const nested = JSON.parse(`${'['.repeat(50)}${']'.repeat(50)}`) as unknown;
    const started = Date.now();
    const task = normaliseTask({
      id: 't',
      status: { state: 'completed' },
      artifacts: [{ artifactId: 'a', parts: [{ kind: 'data', data: deep }, { kind: 'data', data: nested }, { kind: 'data', data: { a: [1] } }] }],
    });
    assert.ok(Date.now() - started < 1_000);
    assert.ok(task.artifactText.includes('"(data nested more than 100 levels deep, not shown)"'), 'too deep: a note');
    assert.ok(task.artifactText.includes(`\`\`\`json\n${'['.repeat(50)}${']'.repeat(50)}\n\`\`\``), 'deep data on one line');
    assert.ok(task.artifactText.includes('```json\n{\n  "a": [\n    1\n  ]\n}\n```'), 'small data indented');
  });

  it('normalises a v0.3 task with text, data and file parts', () => {
    const task = normaliseTask(V03_TASK);
    assert.equal(task.id, 't1');
    assert.equal(task.contextId, 'c1');
    assert.equal(task.state, 'completed');
    assert.equal(task.statusText, 'Done.');
    assert.equal(
      task.artifactText,
      'Answer line 1\nAnswer line 2\n\n```json\n{\n  "key": "PROJ-1"\n}\n```\n\n[file r.pdf: https://x/r.pdf]',
    );
    assert.deepEqual(task.history, [{ role: 'user', text: 'Q', contextId: undefined, taskId: undefined }]);
    assert.equal(answerText(task), task.artifactText);
  });

  it('joins text fragments of one artifact directly but keeps message parts on separate lines', () => {
    const task = normaliseTask({
      id: 't',
      status: { state: 'completed', message: { parts: [{ text: 'first' }, { text: 'second' }] } },
      artifacts: [{ parts: [{ text: 'gam' }, { text: 'ma' }, { text: ' ray' }, { data: { n: 1 } }] }],
    });
    assert.equal(task.artifactText, 'gamma ray\n```json\n{\n  "n": 1\n}\n```');
    assert.equal(task.statusText, 'first\nsecond');
  });

  it('normalises a v1.0 task', () => {
    const task = normaliseTask(V1_TASK);
    assert.equal(task.state, 'input-required');
    assert.equal(task.statusText, 'Which project?');
    assert.equal(task.artifactText, '');
    assert.equal(task.history[1]?.text, '[file f.png: https://x/f.png]');
    assert.equal(answerText(task), 'Which project?');
  });

  it('falls back to the last agent message in history', () => {
    const task = normaliseTask({
      id: 't',
      status: { state: 'completed' },
      history: [
        { role: 'agent', parts: [{ kind: 'text', text: 'first' }] },
        { role: 'agent', parts: [{ kind: 'text', text: 'last' }] },
        { role: 'user', parts: [{ kind: 'text', text: 'thanks' }] },
      ],
    });
    assert.equal(answerText(task), 'last');
  });

  it('unwraps v1.0 {task} and {message} results', () => {
    const task = normaliseSendResult({ task: V1_TASK });
    assert.equal(task.kind, 'task');
    const msg = normaliseSendResult({ message: { role: 'ROLE_AGENT', contextId: 'c', parts: [{ text: 'hello' }] } });
    assert.deepEqual(msg, { kind: 'message', message: { role: 'agent', text: 'hello', contextId: 'c', taskId: undefined } });
  });

  it('recognises v0.3 results by kind', () => {
    assert.equal(normaliseSendResult(V03_TASK).kind, 'task');
    const msg = normaliseSendResult({ kind: 'message', role: 'agent', parts: [{ kind: 'text', text: 'hey' }] });
    assert.equal(msg.kind === 'message' && msg.message.text, 'hey');
  });

  it('rejects results that are neither', () => {
    assert.throws(() => normaliseSendResult(null), /no result/);
    assert.throws(() => normaliseSendResult({ status: {} }), /did not contain a task/);
  });
});

interface Recorded {
  headers: Headers;
  body: { jsonrpc: string; id: number; method: string; params: unknown };
}

function recordingFetch(responses: Response[]): { fetchFn: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls.push({ headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    const next = responses.shift();
    if (!next) throw new Error('unexpected request');
    return next;
  }) as typeof fetch;
  return { fetchFn, calls };
}

function tokens(...renewed: string[]) {
  let renewals = 0;
  return {
    get renewals() {
      return renewals;
    },
    accessToken: async () => 'initial',
    renew: async () => ({ accessToken: renewed[renewals++] ?? 'renewed' }),
  };
}

const rpc = (result: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result });

describe('A2AClient', () => {
  it('sends v0.3 requests without the A2A-Version header', async () => {
    const { fetchFn, calls } = recordingFetch([rpc(V03_TASK)]);
    const client = new A2AClient({ url: 'https://a2a/v1', version: '0.3' }, tokens(), { fetchFn });
    const task = await client.getTask('t1');
    assert.equal(task.id, 't1');
    assert.equal(calls[0]?.body.method, 'tasks/get');
    assert.deepEqual(calls[0]?.body.params, { id: 't1' });
    assert.equal(calls[0]?.body.jsonrpc, '2.0');
    assert.equal(calls[0]?.headers.get('authorization'), 'Bearer initial');
    assert.equal(calls[0]?.headers.has('a2a-version'), false);
  });

  it('sends v1.0 requests with A2A-Version: 1.0', async () => {
    const { fetchFn, calls } = recordingFetch([rpc({ task: V1_TASK })]);
    const client = new A2AClient({ url: 'https://a2a/v1', version: '1.0' }, tokens(), { fetchFn });
    const result = await client.sendMessage({ text: 'hi' });
    assert.equal(result.kind, 'task');
    assert.equal(calls[0]?.body.method, 'SendMessage');
    assert.equal(calls[0]?.headers.get('a2a-version'), '1.0');
  });

  it('renews the token once after a 401 and retries', async () => {
    const auth = tokens('fresh');
    const { fetchFn, calls } = recordingFetch([new Response('', { status: 401 }), rpc(V03_TASK)]);
    const client = new A2AClient({ url: 'https://a2a/v1', version: '0.3' }, auth, { fetchFn });
    await client.cancelTask('t1');
    assert.equal(auth.renewals, 1);
    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.headers.get('authorization'), 'Bearer fresh');
    assert.equal(calls[1]?.body.method, 'tasks/cancel');
  });

  it('surfaces a second 401 as an HttpError', async () => {
    const { fetchFn } = recordingFetch([new Response('', { status: 401 }), new Response('nope', { status: 401 })]);
    const client = new A2AClient({ url: 'https://a2a/v1', version: '0.3' }, tokens(), { fetchFn });
    await assert.rejects(client.getTask('t'), (err: unknown) => err instanceof HttpError && err.status === 401);
  });

  it('throws JSON-RPC errors, even when sent with an HTTP error status', async () => {
    const { fetchFn } = recordingFetch([
      Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32001, message: 'Task not found' } }, { status: 404 }),
    ]);
    const client = new A2AClient({ url: 'https://a2a/v1', version: '0.3' }, tokens(), { fetchFn });
    await assert.rejects(
      client.getTask('missing'),
      (err: unknown) => err instanceof JsonRpcError && err.code === -32001 && /Task not found/.test(err.message),
    );
  });

  it('sends static headers and no Authorization header without a token provider', async () => {
    const { fetchFn, calls } = recordingFetch([rpc(V03_TASK)]);
    const client = new A2AClient({ url: 'https://a2a/v1', version: '0.3' }, undefined, { fetchFn, headers: { 'X-Api-Key': 'k' } });
    await client.getTask('t1');
    assert.equal(calls[0]?.headers.get('x-api-key'), 'k');
    assert.equal(calls[0]?.headers.has('authorization'), false);
  });

  it('does not retry a 401 without a token provider', async () => {
    const { fetchFn, calls } = recordingFetch([new Response('', { status: 401 })]);
    const client = new A2AClient({ url: 'https://a2a/v1', version: '0.3' }, undefined, { fetchFn });
    await assert.rejects(client.getTask('t'), (err: unknown) => err instanceof HttpError && err.status === 401);
    assert.equal(calls.length, 1);
  });

  it('ignores static headers when a token provider is used', async () => {
    const { fetchFn, calls } = recordingFetch([rpc(V03_TASK)]);
    const client = new A2AClient({ url: 'https://a2a/v1', version: '0.3' }, tokens(), { fetchFn, headers: { 'X-Api-Key': 'k' } });
    await client.getTask('t1');
    assert.equal(calls[0]?.headers.has('x-api-key'), false);
    assert.equal(calls[0]?.headers.get('authorization'), 'Bearer initial');
  });

  it('reports a non-JSON-RPC error body as the HTTP error it is', async () => {
    const { fetchFn } = recordingFetch([Response.json({ error: 'missing or wrong X-Api-Key' }, { status: 401 })]);
    const client = new A2AClient({ url: 'https://a2a/v1', version: '1.0' }, undefined, { fetchFn });
    await assert.rejects(
      client.getTask('t'),
      (err: unknown) => err instanceof HttpError && err.status === 401 && /X-Api-Key/.test(err.message),
    );
  });

  it('increments request ids', async () => {
    const { fetchFn, calls } = recordingFetch([rpc(V03_TASK), rpc(V03_TASK)]);
    const client = new A2AClient({ url: 'https://a2a/v1', version: '0.3' }, tokens(), { fetchFn });
    await client.getTask('a');
    await client.getTask('b');
    assert.notEqual(calls[0]?.body.id, calls[1]?.body.id);
  });
});

describe('sendAndWait', () => {
  const task = (state: string, text = ''): NormalisedTask =>
    normaliseTask({ id: 't', contextId: 'c', status: { state }, artifacts: text ? [{ parts: [{ text }] }] : [] });

  function fakeClient(first: SendResult, polls: NormalisedTask[]) {
    const polled: string[] = [];
    return {
      polled,
      sendMessage: async () => first,
      getTask: async (id: string) => {
        polled.push(id);
        const next = polls.shift();
        if (!next) throw new Error('polled too often');
        return next;
      },
    };
  }

  /** Virtual clock: sleeping advances time instantly. */
  function clock() {
    let t = 0;
    const sleeps: number[] = [];
    return { sleeps, now: () => t, sleep: async (ms: number) => void (sleeps.push(ms), (t += ms)) };
  }

  it('returns a direct message without polling', async () => {
    const client = fakeClient({ kind: 'message', message: { role: 'agent', text: 'hi' } }, []);
    const result = await sendAndWait(client, { text: 'x' }, { timeoutMs: 1000, ...clock() });
    assert.equal(result.kind, 'message');
    assert.equal(client.polled.length, 0);
  });

  it('polls with backoff until the task completes', async () => {
    const client = fakeClient({ kind: 'task', task: task('submitted') }, [task('working'), task('working'), task('completed', 'answer')]);
    const c = clock();
    const result = await sendAndWait(client, { text: 'x' }, { timeoutMs: 60_000, pollIntervalMs: 1000, maxPollIntervalMs: 2000, ...c });
    assert.equal(result.kind === 'task' && result.timedOut, false);
    assert.equal(result.kind === 'task' && answerText(result.task), 'answer');
    assert.deepEqual(c.sleeps, [1000, 1500, 2000]);
  });

  it('stops polling when input is required', async () => {
    const client = fakeClient({ kind: 'task', task: task('working') }, [task('TASK_STATE_INPUT_REQUIRED')]);
    const result = await sendAndWait(client, { text: 'x' }, { timeoutMs: 60_000, ...clock() });
    assert.equal(result.kind === 'task' && result.task.state, 'input-required');
    assert.equal(client.polled.length, 1);
  });

  const asking = (question: string, timestamp: string): NormalisedTask =>
    normaliseTask({ id: 't', contextId: 'c', status: { state: 'input-required', timestamp, message: { parts: [{ text: question }] } } });

  it("keeps polling past a resumed task's stale input-required snapshot", async () => {
    const stale = asking('Which project?', '2026-01-01T00:00:00Z');
    const client = fakeClient({ kind: 'task', task: stale }, [stale, task('working'), task('completed', 'Done for DEMO')]);
    const result = await sendAndWait(client, { text: 'DEMO', contextId: 'c', taskId: 't' }, { timeoutMs: 60_000, ...clock() });
    assert.equal(result.kind === 'task' && result.task.state, 'completed');
    assert.equal(result.kind === 'task' && answerText(result.task), 'Done for DEMO');
    assert.equal(client.polled.length, 3);
  });

  it('stops when a resumed task asks a new question', async () => {
    const client = fakeClient({ kind: 'task', task: asking('Which project?', '2026-01-01T00:00:00Z') }, [
      asking('Which project?', '2026-01-01T00:00:00Z'),
      asking('Which board?', '2026-01-01T00:00:05Z'),
    ]);
    const result = await sendAndWait(client, { text: 'DEMO', taskId: 't' }, { timeoutMs: 60_000, ...clock() });
    assert.equal(result.kind === 'task' && result.task.statusText, 'Which board?');
  });

  it('treats an interrupted state as settled for new tasks', async () => {
    const client = fakeClient({ kind: 'task', task: asking('Which project?', '2026-01-01T00:00:00Z') }, []);
    const result = await sendAndWait(client, { text: 'create an issue' }, { timeoutMs: 60_000, ...clock() });
    assert.equal(result.kind === 'task' && result.task.state, 'input-required');
    assert.equal(client.polled.length, 0);
  });

  it('returns the running task when the deadline passes', async () => {
    const client = fakeClient({ kind: 'task', task: task('working') }, [task('working'), task('working'), task('working')]);
    const c = clock();
    const result = await sendAndWait(client, { text: 'x' }, { timeoutMs: 2_000, pollIntervalMs: 1000, ...c });
    assert.equal(result.kind === 'task' && result.timedOut, true);
    assert.equal(result.kind === 'task' && result.task.state, 'working');
    assert.deepEqual(c.sleeps, [1000, 1000]);
  });
});
