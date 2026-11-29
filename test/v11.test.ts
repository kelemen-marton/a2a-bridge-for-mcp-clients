/** A2A 1.1 (release candidate) compatibility: version, timeline, generation and new stream payloads. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  A2AClient,
  buildSendParams,
  methodsFor,
  normaliseTask,
  sendAndWait,
  StreamAccumulator,
  StreamRejectedError,
  versionHeaders,
  type NormalisedTask,
} from '../src/a2a.ts';
import { selectEndpoint } from '../src/card.ts';

describe('A2A 1.1 wire format', () => {
  it('uses the v1 methods and asks for 1.1 in A2A-Version', () => {
    assert.equal(methodsFor('1.1').send, 'SendMessage');
    assert.deepEqual(versionHeaders('1.1'), { 'A2A-Version': '1.1' });
    assert.deepEqual(versionHeaders('0.3'), {});
  });

  it('selects 1.1 interfaces, keeping their tenant', () => {
    const endpoint = selectEndpoint({
      supportedInterfaces: [{ url: 'https://a.example/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.1.0-rc', tenant: 't' }],
    });
    assert.deepEqual(endpoint, { url: 'https://a.example/a2a', version: '1.1', tenant: 't' });
  });

  it('sends typed input as a data part with its media type, and preferred output modes first', () => {
    const params = buildSendParams('1.1', {
      text: 'quote please',
      messageId: 'm',
      data: { mediaType: 'application/vnd.example.rfq.v1+json', value: { cases: 3 } },
      acceptedOutputModes: ['application/vnd.example.quote.v1+json', 'text/plain'],
    });
    const message = params['message'] as { parts: unknown[] };
    assert.deepEqual(message.parts, [{ text: 'quote please' }, { data: { cases: 3 }, mediaType: 'application/vnd.example.rfq.v1+json' }]);
    assert.deepEqual((params['configuration'] as { acceptedOutputModes: string[] }).acceptedOutputModes, [
      'application/vnd.example.quote.v1+json',
      'text/plain',
      'text/markdown',
      'application/json',
    ]);
  });

  it('refuses typed input over v0.3, whose data parts have no media type', () => {
    assert.throws(() => buildSendParams('0.3', { text: 'x', data: { mediaType: 'application/x+json', value: {} } }), /needs A2A v1.0/);
  });
});

describe('A2A 1.1 tasks', () => {
  it('reads the timeline in generation order when there is no history', () => {
    const task = normaliseTask({
      id: 't',
      generation: '7',
      status: { state: 'TASK_STATE_COMPLETED' },
      timeline: [
        { generation: '5', status: { state: 'TASK_STATE_COMPLETED', message: { role: 'ROLE_AGENT', parts: [{ text: 'Done.' }] } } },
        { generation: '1', message: { role: 'ROLE_USER', parts: [{ text: 'Do it' }] } },
        { generation: '3', futureKind: { anything: true } },
      ],
    });
    assert.deepEqual(task.history.map((m) => `${m.role}:${m.text}`), ['user:Do it', 'agent:Done.']);
    assert.equal(task.generation, 7);
  });

  it('prefers history when a server sends both', () => {
    const task = normaliseTask({
      id: 't',
      status: { state: 'TASK_STATE_WORKING' },
      history: [{ role: 'ROLE_USER', parts: [{ text: 'from history' }] }],
      timeline: [{ generation: '1', message: { role: 'ROLE_USER', parts: [{ text: 'from timeline' }] } }],
    });
    assert.deepEqual(task.history.map((m) => m.text), ['from history']);
  });

  it('labels data parts with a specific media type', () => {
    const task = normaliseTask({
      id: 't',
      status: { state: 'TASK_STATE_COMPLETED' },
      artifacts: [{ artifactId: 'a', parts: [{ data: { total: 5 }, mediaType: 'application/vnd.example.quote.v1+json' }] }],
    });
    assert.equal(task.artifactText, 'application/vnd.example.quote.v1+json:\n```json\n{\n  "total": 5\n}\n```');
  });

  it('treats a resumed snapshot with a newer generation as new', async () => {
    // Same state, timestamp and text: only the generation tells the new question from the old one.
    const asking = (generation: string): unknown => ({
      id: 't',
      generation,
      status: { state: 'TASK_STATE_INPUT_REQUIRED', message: { role: 'ROLE_AGENT', parts: [{ text: 'Which one?' }] } },
    });
    const polls: NormalisedTask[] = [normaliseTask(asking('4'))];
    const client = {
      sendMessage: async () => ({ kind: 'task' as const, task: normaliseTask(asking('2')) }),
      getTask: async () => polls.shift()!,
    };
    const result = await sendAndWait(client, { text: 'the first', taskId: 't' }, { timeoutMs: 1_000, sleep: async () => {} });
    assert.equal(result.kind === 'task' && result.task.generation, 4);
  });
});

describe('A2A 1.1 stream payloads', () => {
  it('records messageUpdate events and their generation', () => {
    const acc = new StreamAccumulator();
    acc.apply({ task: { id: 't', contextId: 'c', status: { state: 'TASK_STATE_WORKING' } } });
    acc.apply({ messageUpdate: { taskId: 't', contextId: 'c', generation: '3', message: { role: 'ROLE_USER', parts: [{ text: 'more' }] } } });
    acc.apply({ statusUpdate: { taskId: 't', contextId: 'c', generation: '4', status: { state: 'TASK_STATE_COMPLETED' } } });
    const result = acc.result();
    assert.ok(result?.kind === 'task');
    assert.deepEqual(result.task.history.map((m) => m.text), ['more']);
    assert.equal(result.task.generation, 4);
  });

  it('skips payload kinds it does not know', () => {
    const acc = new StreamAccumulator();
    acc.apply({ task: { id: 't', status: { state: 'TASK_STATE_WORKING' } } });
    acc.apply({ somethingFromV12: { taskId: 't' } });
    acc.apply({ statusUpdate: { taskId: 't', status: { state: 'TASK_STATE_COMPLETED' } } });
    assert.equal(acc.done, true);
  });

  it('turns a StreamError into a rejection naming its code', async () => {
    const acc = new StreamAccumulator();
    assert.throws(
      () => acc.apply({ error: { taskId: 't', code: 'INVALID_ARGUMENT', message: 'bad part', referenceId: 'm1' } }),
      (err: unknown) => err instanceof StreamRejectedError && err.code === 'INVALID_ARGUMENT' && err.referenceId === 'm1' && /bad part/.test(err.message),
    );

    const sse = 'data: {"jsonrpc":"2.0","id":1,"result":{"error":{"code":"UNAVAILABLE","message":"busy"}}}\n\n';
    const fetchFn = (async () => new Response(sse, { headers: { 'content-type': 'text/event-stream' } })) as typeof fetch;
    const client = new A2AClient({ url: 'https://a.example/a2a', version: '1.1' }, undefined, { fetchFn });
    await assert.rejects(client.streamMessage({ text: 'hi' }, { timeoutMs: 1_000 }), /A2A stream error UNAVAILABLE: busy/);
  });
});
