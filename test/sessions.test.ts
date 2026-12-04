import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  it('saves no titles when titles are off, and clears earlier ones on the next write', async () => {
    const { file } = await store();
    await new SessionStore(file).record({ ...base, contextId: 'c1', title: 'confidential plan for PROJ-1' });
    const off = new SessionStore(file, { titles: false });
    await off.record({ ...base, contextId: 'c2', title: 'another secret' });
    const raw = await readFile(file, 'utf8');
    assert.doesNotMatch(raw, /confidential|secret/);
    assert.deepEqual((await off.all()).map((s) => s.title), ['', '']);
  });

  it('records conversations and their tasks, newest task last', async () => {
    let t = 1_000;
    const { sessions } = await store({ now: () => t });
    await sessions.record({ ...base, site: 'abc.atlassian.net', contextId: 'c1', taskId: 't1', state: 'input-required', title: `Which issue did I edit last?\n${'x'.repeat(200)}` });
    t = 2_000;
    await sessions.record({ ...base, site: 'abc.atlassian.net', contextId: 'c1', taskId: 't1', state: 'completed', title: 'ignored for an existing session' });
    await sessions.record({ ...base, site: 'abc.atlassian.net', contextId: 'c1', taskId: 't2', state: 'working' });
    const [s] = await sessions.find('rovo', { contextId: 'c1' });
    assert.equal(s!.site, 'abc.atlassian.net');
    assert.ok(s!.title.startsWith('Which issue did I edit last?') && s!.title.length <= 81 && !s!.title.includes('\n'));
    assert.deepEqual(s!.tasks.map((x) => [x.id, x.state]), [['t1', 'completed'], ['t2', 'working']]);
    assert.equal(currentTask(s!)?.id, 't2');
    assert.equal((await sessions.find('rovo', { taskId: 't1' }))[0]?.contextId, 'c1');
    assert.deepEqual(await sessions.find('other', { contextId: 'c1' }), []);
  });

  it('keeps conversations apart per site, even with the same ids', async () => {
    const { sessions } = await store();
    await sessions.record({ ...base, site: 'a.atlassian.net', contextId: 'same', taskId: 't', state: 'working' });
    await sessions.record({ ...base, site: 'b.atlassian.net', contextId: 'same', taskId: 't', state: 'input-required' });
    await sessions.setTaskState({ agent: 'rovo', site: 'a.atlassian.net' }, 't', 'completed');
    const found = await sessions.find('rovo', { contextId: 'same' });
    assert.deepEqual(found.map((s) => [s.site, currentTask(s)?.state]).sort(), [['a.atlassian.net', 'completed'], ['b.atlassian.net', 'input-required']]);
  });

  it('saves only ids in the accepted form, and never interface URLs', async () => {
    const { sessions, file } = await store();
    await sessions.record({ ...base, contextId: `x\nsite: evil`, taskId: 't' });
    await sessions.record({ ...base, contextId: 'c'.repeat(201) });
    await sessions.record({ ...base, contextId: 'ok', taskId: 'bad id', state: 'working' });
    await sessions.record({ ...base, contextId: 'good', routing: { tenant: 'billing', url: 'https://api.example/other/path', extensions: ['urn:x'] } });
    const all = await sessions.all();
    assert.deepEqual(all.map((s) => s.contextId), ['good']);
    assert.deepEqual(all[0]!.routing, { tenant: 'billing', extensions: ['urn:x'] });
    assert.doesNotMatch(await readFile(file, 'utf8'), /other\/path/);
  });

  it('drops malformed records and ignores oversized or foreign files', async () => {
    const { sessions, file } = await store();
    const good = { agent: 'rovo', contextId: 'c1', title: 't', route: 'none', routing: {}, createdAt: Date.now(), updatedAt: Date.now(), tasks: [] };
    await writeFile(file, JSON.stringify({ version: 1, sessions: [good, { ...good, contextId: 'c2', tasks: 'nope' }, { ...good, contextId: 'c3', routing: { url: 5 } }, 42] }));
    assert.deepEqual((await sessions.all()).map((s) => s.contextId), ['c1', 'c3']);
    assert.deepEqual(await sessions.find('rovo', { contextId: 'c2' }), []);
    await writeFile(file, JSON.stringify({ version: 2, sessions: [good] }));
    assert.deepEqual(await sessions.all(), []);
    await writeFile(file, ' '.repeat(5 * 1024 * 1024));
    assert.deepEqual(await sessions.all(), []);
  });

  it('marks lost tasks, updates states, hides expired sessions and prunes', async () => {
    let t = 0;
    const { sessions, file } = await store({ now: () => t, maxSessions: 2, maxAgeMs: 10_000 });
    for (const [i, at] of [1_000, 2_000, 3_000].entries()) {
      t = at;
      await sessions.record({ ...base, contextId: `c${i}`, taskId: `t${i}`, state: 'working' });
    }
    assert.deepEqual((await sessions.all()).map((s) => s.contextId), ['c2', 'c1']);
    await sessions.setTaskState({ agent: 'rovo' }, 't2', 'completed');
    await sessions.markLost({ agent: 'rovo' }, 't1', 'gone\nfor good');
    const [c2, c1] = await sessions.all();
    assert.equal(currentTask(c2!)?.state, 'completed');
    assert.equal(c1!.lost, 'gone for good');
    t = 20_000;
    assert.deepEqual(await sessions.all(), [], 'expired sessions are hidden before the next write');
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

  it('forgets the conversations a predicate selects, and returns them', async () => {
    const { sessions } = await store();
    await sessions.record({ ...base, site: 'a.atlassian.net', contextId: 'same', taskId: 't1', state: 'completed' });
    await sessions.record({ ...base, site: 'b.atlassian.net', contextId: 'same', taskId: 't2', state: 'completed' });
    await sessions.record({ ...base, contextId: 'other' });
    const removed = await sessions.forget((s) => s.site === 'a.atlassian.net' && s.contextId === 'same');
    assert.deepEqual(removed.map((s) => [s.site, s.contextId]), [['a.atlassian.net', 'same']]);
    assert.deepEqual((await sessions.all()).map((s) => [s.site, s.contextId]).sort(), [[undefined, 'other'], ['b.atlassian.net', 'same']]);
    assert.deepEqual(await sessions.forget(() => false), []);
  });

  it('judges conversations as they are when forgetting, not as a caller last saw them', async () => {
    const { sessions } = await store();
    await sessions.record({ ...base, contextId: 'c1', taskId: 't1', state: 'completed' });
    const seen = await sessions.all();
    assert.equal(currentTask(seen[0]!)?.state, 'completed');
    // Another process starts a new task in the conversation before the forget runs.
    await sessions.record({ ...base, contextId: 'c1', taskId: 't2', state: 'working' });
    const removed = await sessions.forget((s) => currentTask(s)?.state === 'completed');
    assert.deepEqual(removed, []);
    assert.equal(currentTask((await sessions.all())[0]!)?.id, 't2');
  });

  it('reports a failed forget, unlike the best-effort writes', async () => {
    // A directory that is a regular file cannot hold the store on any platform.
    const { file } = await store();
    await writeFile(file, '');
    await assert.rejects(new SessionStore(join(file, '_sessions.json')).forget(() => true));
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
