import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it, mock } from 'node:test';
import { followTask, type NormalisedTask } from '../src/a2a.ts';
import { currentTask, SessionStore } from '../src/sessions.ts';

mock.method(console, 'error', () => {});
const dirs: string[] = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});
async function store(opts: ConstructorParameters<typeof SessionStore>[1] = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'a2a-sessions-'));
  dirs.push(dir);
  const file = join(dir, '_sessions.json');
  return { file, sessions: new SessionStore(file, opts) };
}
const base = { agent: 'rovo', route: 'none' as const, routing: {} };

describe('SessionStore', () => {
  it('records conversations and their tasks, newest task last', async () => {
    let t = 1_000;
    const { sessions } = await store({ now: () => t });
    await sessions.record({ ...base, site: 'abc.atlassian.net', contextId: 'c1', taskId: 't1', state: 'input-required', title: `Which issue did I edit last?\n${'x'.repeat(200)}` });
    t = 2_000;
    await sessions.record({ ...base, contextId: 'c1', taskId: 't1', state: 'completed', title: 'ignored for an existing session' });
    await sessions.record({ ...base, contextId: 'c1', taskId: 't2', state: 'working' });
    const s = (await sessions.find('rovo', { contextId: 'c1' }))!;
    assert.equal(s.site, 'abc.atlassian.net');
    assert.ok(s.title.startsWith('Which issue did I edit last?') && s.title.length <= 81 && !s.title.includes('\n'));
    assert.deepEqual(s.tasks.map((x) => [x.id, x.state]), [['t1', 'completed'], ['t2', 'working']]);
    assert.equal(currentTask(s)?.id, 't2');
    assert.equal((await sessions.find('rovo', { taskId: 't1' }))?.contextId, 'c1');
    assert.equal(await sessions.find('other', { contextId: 'c1' }), undefined);
  });

  it('marks lost tasks, updates states, and prunes old or excess sessions', async () => {
    let t = 0;
    const { sessions, file } = await store({ now: () => t, maxSessions: 2, maxAgeMs: 10_000 });
    for (const [i, at] of [1_000, 2_000, 3_000].entries()) {
      t = at;
      await sessions.record({ ...base, contextId: `c${i}`, taskId: `t${i}`, state: 'working' });
    }
    assert.deepEqual((await sessions.all()).map((s) => s.contextId), ['c2', 'c1']);
    await sessions.setTaskState('rovo', 't2', 'completed');
    await sessions.markLost('rovo', 't1', 'gone\nfor good');
    const [c2, c1] = await sessions.all();
    assert.equal(currentTask(c2!)?.state, 'completed');
    assert.equal(c1!.lost, 'gone for good');
    t = 20_000;
    await sessions.record({ ...base, contextId: 'fresh' });
    assert.deepEqual((await sessions.all()).map((s) => s.contextId), ['fresh']);
    assert.match(await readFile(file, 'utf8'), /"version": 1/);
  });

  it('serialises writers from several processes', async () => {
    const { file } = await store();
    const writers = Array.from({ length: 8 }, () => new SessionStore(file));
    await Promise.all(writers.map((w, i) => w.record({ ...base, contextId: `c${i}` })));
    assert.equal((await new SessionStore(file).all()).length, 8);
  });

  it('is empty, never failing, when the file cannot be used', async () => {
    const broken = new SessionStore('/nonexistent/dir/_sessions.json');
    assert.deepEqual(await broken.all(), []);
    await broken.record({ ...base, contextId: 'c' });
  });
});

describe('followTask', () => {
  const working: NormalisedTask = { id: 't', state: 'working', statusText: '', artifactText: '', history: [] };
  const done = (text: string) => ({ kind: 'task' as const, task: { ...working, state: 'completed' as const, artifactText: text }, timedOut: false });

  it('re-attaches to the stream of a streaming agent', async () => {
    const calls: string[] = [];
    const client = {
      resubscribe: async () => (calls.push('resubscribe'), done('streamed')),
      getTask: async () => (calls.push('get'), working),
    };
    const result = await followTask(client, working, { timeoutMs: 5_000, streaming: true });
    assert.equal(result.kind === 'task' && result.task.artifactText, 'streamed');
    assert.deepEqual(calls, ['resubscribe']);
  });

  it('polls when re-attaching is unsupported, or for agents without streaming', async () => {
    const calls: string[] = [];
    const client = {
      resubscribe: async () => {
        calls.push('resubscribe');
        throw new Error('A2A error -32601: Method not found');
      },
      getTask: async () => (calls.push('get'), { ...working, state: 'completed' as const }),
    };
    await followTask(client, working, { timeoutMs: 5_000, streaming: true, sleep: async () => {} });
    assert.deepEqual(calls, ['resubscribe', 'get']);
    calls.length = 0;
    await followTask(client, working, { timeoutMs: 5_000, streaming: false, sleep: async () => {} });
    assert.deepEqual(calls, ['get']);
  });

  it('re-attaches at most twice before polling', async () => {
    const calls: string[] = [];
    const client = {
      resubscribe: async () => (calls.push('resubscribe'), { kind: 'task' as const, task: working, timedOut: false }),
      getTask: async () => (calls.push('get'), { ...working, state: 'completed' as const }),
    };
    await followTask(client, working, { timeoutMs: 5_000, streaming: true, sleep: async () => {} });
    assert.deepEqual(calls, ['resubscribe', 'resubscribe', 'get']);
  });
});
