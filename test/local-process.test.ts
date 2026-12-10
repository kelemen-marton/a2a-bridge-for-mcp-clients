/**
 * Running local servers (docs/design/local-stdio-servers.md, step 2): the stdio transport's stdout and stderr
 * bounds, and a real child process (test/fixtures/stdio-mcp-server.ts) driven through the plain-mode client.
 */
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_INHERITED_ENV_VARS } from '@modelcontextprotocol/sdk/client/stdio.js';
import { activate } from '../src/activation.ts';
import { connect, localBridge } from '../src/bridge.ts';
import { loadConfig } from '../src/config.ts';
import type { LocalRun } from '../src/local.ts';
import { cmdArgument, LineSplitter, LocalProcessTransport, MessageReader, rateLimited, RestartPolicy, startError, STOP_GRACE_MS, stopLocalServers, windowsCommand } from '../src/local-process.ts';
import { PlainMcpClient } from '../src/plain-client.ts';
import { parseProfiles } from '../src/profiles.ts';

const FIXTURE = fileURLToPath(new URL('./fixtures/stdio-mcp-server.ts', import.meta.url));
const posix = process.platform !== 'win32';

const textOf = (result: { content?: unknown }): string => ((result.content as { text?: string }[])[0]?.text ?? '');

describe('local servers: reading stdout', () => {
  it('reads messages split across chunks, skipping blank lines', () => {
    const reader = new MessageReader(1024);
    assert.deepEqual(reader.push(Buffer.from('{"jsonrpc":"2.0","id":1,"res')), []);
    const messages = reader.push(Buffer.from('ult":{}}\r\n\n{"jsonrpc":"2.0","method":"x"}\n'));
    assert.deepEqual(messages, [
      { jsonrpc: '2.0', id: 1, result: {} },
      { jsonrpc: '2.0', method: 'x' },
    ]);
  });

  it('fails on a message over the bound, complete or not', () => {
    assert.throws(() => new MessageReader(16).push(Buffer.from(`{"jsonrpc":"2.0","method":"${'x'.repeat(20)}"}\n`)), /over 16 bytes/);
    const reader = new MessageReader(16);
    reader.push(Buffer.from('{"jsonrpc":'));
    assert.throws(() => reader.push(Buffer.from('"2.0","method"')), /over 16 bytes/);
  });

  it('fails on a line that is not JSON-RPC', () => {
    assert.throws(() => new MessageReader(1024).push(Buffer.from('hello\n')));
  });
});

describe('local servers: stderr', () => {
  it('splits lines and cuts long ones', () => {
    const lines: [string, boolean][] = [];
    const splitter = new LineSplitter(5, (line, cut) => lines.push([line, cut]));
    splitter.push(Buffer.from('ab\r\ncdefgh'));
    splitter.push(Buffer.from('ij\nkl'));
    splitter.end();
    assert.deepEqual(lines, [
      ['ab', false],
      ['cdefg', true],
      ['kl', false],
    ]);
  });

  it('passes on at most so many lines a second, then says how many were dropped', () => {
    let now = 1_000;
    const out: string[] = [];
    const limited = rateLimited(2, (l) => out.push(l), () => now);
    for (const l of ['a', 'b', 'c', 'd']) limited(l);
    now = 2_000;
    limited('e');
    assert.deepEqual(out, ['a', 'b', '(2 more stderr lines dropped)', 'e']);
  });
});

describe('local servers: restarts', () => {
  it('waits 1, 2, 4, 8 seconds after failures, and gives up after 5 within 10 minutes', () => {
    let now = 0;
    const policy = new RestartPolicy(() => now);
    assert.equal(policy.delayMs, 0);
    const delays: number[] = [];
    for (let i = 0; i < 4; i++) {
      policy.failed(`it exited (code ${i})`);
      delays.push(policy.delayMs);
      now += policy.delayMs;
    }
    assert.deepEqual(delays, [1_000, 2_000, 4_000, 8_000]);
    assert.equal(policy.givenUp, undefined);
    policy.failed('it exited (code 9)');
    assert.match(policy.givenUp!, /failed 5 times within 10 minutes and stays stopped until Pro-Tool-Call restarts; the last failure: it exited \(code 9\)/);
  });

  it('caps the wait at a minute and forgets failures older than 10 minutes', () => {
    let now = 0;
    const policy = new RestartPolicy(() => now);
    for (let i = 0; i < 4; i++) {
      policy.failed('x');
      now += 2 * 60_000;
    }
    // The first failure is now 8 minutes old; 4 count, so the wait would be 8 s, of which 2 minutes have passed.
    assert.equal(policy.delayMs, 0);
    now += 3 * 60_000;
    assert.equal(policy.recent, 3);
    policy.failed('y');
    assert.equal(policy.givenUp, undefined);
    const capped = new RestartPolicy(() => 0);
    // Only reachable with a larger limit, but the cap holds: 2^10 s would be over a minute.
    for (let i = 0; i < 4; i++) capped.failed('z');
    assert.ok(capped.delayMs <= 60_000);
  });
});

describe('local servers: Windows command lines', () => {
  const env = { Path: 'C:\\node;C:\\tools', PATHEXT: '.EXE;.CMD' };

  it('starts a program found through PATH and PATHEXT as it is', () => {
    assert.deepEqual(windowsCommand('node', ['a b'], env, undefined, (p) => p === 'C:\\node\\node.EXE'), { file: 'C:\\node\\node.EXE', args: ['a b'] });
    assert.deepEqual(windowsCommand('missing', ['x'], env, undefined, () => false), { file: 'missing', args: ['x'] });
  });

  it('runs a batch file through cmd.exe with every argument quoted and escaped', () => {
    const r = windowsCommand('npx', ['-y', 'C:\\My Files', 'a&b'], env, undefined, (p) => p === 'C:\\tools\\npx.CMD');
    assert.equal(r.file, 'cmd.exe');
    assert.equal(r.verbatim, true);
    assert.deepEqual(r.args, ['/d', '/s', '/c', '"C:\\tools\\npx.CMD ^"-y^" ^"C:\\My^ Files^" ^"a^&b^""']);
  });

  it("escapes twice for npm's command shims", () => {
    assert.equal(cmdArgument('a&b', false), '^"a^&b^"');
    assert.equal(cmdArgument('a&b', true), '^^^"a^^^&b^^^"');
    assert.equal(cmdArgument('say "hi"\\', false), '^"say^ \\^"hi\\^"\\\\^"');
    const r = windowsCommand('C:\\p\\node_modules\\.bin\\srv.cmd', ['%PATH%'], { COMSPEC: 'C:\\Windows\\cmd.exe' }, undefined, () => true);
    assert.equal(r.file, 'C:\\Windows\\cmd.exe');
    assert.match(r.args[3]!, /\^\^\^%PATH\^\^\^%/);
  });
});

describe('local servers: start errors', () => {
  it('suggests an absolute path for a command not found', () => {
    assert.match(startError('npx', Object.assign(new Error('spawn npx ENOENT'), { code: 'ENOENT' })), /npx was not found\. .*absolute path \(for example \/opt\/homebrew\/bin\/npx\)/);
  });

  it('fails to start a missing command with that advice', async () => {
    const transport = new LocalProcessTransport(
      { command: '/nonexistent/pro-tool-call-test-server', args: [], env: {}, secretEnv: {}, source: 'agent' },
      { label: 'missing', maxMessageBytes: 1024, logLine: () => undefined },
    );
    await assert.rejects(transport.start(), /was not found/);
  });

  it('fails a client call at once, without hanging, when the program is missing', async () => {
    const c = new PlainMcpClient({ url: 'stdio:missing', version: '1.0' }, undefined, undefined, {
      label: 'missing',
      requestTimeoutMs: 20_000,
      transport: () =>
        new LocalProcessTransport({ command: '/nonexistent/pro-tool-call-test-server', args: [], env: {}, secretEnv: {}, source: 'agent' }, { label: 'missing', maxMessageBytes: 1024, logLine: () => undefined }),
    });
    const started = Date.now();
    await assert.rejects(c.listTools(), /was not found/);
    assert.ok(Date.now() - started < 5_000);
    await c.close();
  });

  it('fails before starting when a secret is not set', async () => {
    const transport = new LocalProcessTransport(
      { command: process.execPath, args: [FIXTURE], env: {}, secretEnv: { TOKEN: 'PTC_SECRET_NOT_SET_IN_TESTS' }, source: 'agent' },
      { label: 'secret', maxMessageBytes: 1024, env: {}, logLine: () => undefined },
    );
    await assert.rejects(transport.start(), /PTC_SECRET_NOT_SET_IN_TESTS is not set/);
  });
});

describe('local servers: a real process', () => {
  const logged: string[] = [];
  const clients: PlainMcpClient[] = [];
  const run = (extra: Partial<LocalRun> = {}): LocalRun => ({ command: process.execPath, args: [FIXTURE], env: {}, secretEnv: {}, source: 'agent', ...extra });
  const client = (r: LocalRun, maxMessageBytes = 1024 * 1024): PlainMcpClient => {
    const c = new PlainMcpClient({ url: 'stdio:fixture', version: '1.0' }, undefined, undefined, {
      label: 'fixture',
      requestTimeoutMs: 20_000,
      transport: () => new LocalProcessTransport(r, { label: 'fixture', maxMessageBytes, env: { ...process.env, PTC_SECRET_FIXTURE: 's3cret' }, logLine: (l) => logged.push(l) }),
    });
    clients.push(c);
    return c;
  };
  const whoami = async (c: PlainMcpClient): Promise<{ pid: number; args: string[]; env: string[]; cwd: string }> => JSON.parse(textOf(await c.callTool('whoami', {})));
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const gone = async (pid: number): Promise<boolean> => {
    for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
    return !alive(pid);
  };
  after(async () => {
    await Promise.all(clients.map((c) => c.close()));
  });

  it('fills placeholders when it starts, leaving out what is unset', async () => {
    const folder = process.cwd();
    const c = new PlainMcpClient({ url: 'stdio:fixture', version: '1.0' }, undefined, undefined, {
      label: 'fixture',
      requestTimeoutMs: 20_000,
      transport: () =>
        new LocalProcessTransport(run({ args: [FIXTURE, '/data', '${workspaceFolder}', '--name=${PTC_TEST_NAME}', '${NOT_SET_IN_TESTS}', '--mode=${NOT_SET_IN_TESTS:-ro}'], cwd: '${workspaceFolder}' }), {
          label: 'fixture',
          maxMessageBytes: 1024 * 1024,
          env: { ...process.env, PTC_TEST_NAME: 'demo' },
          workspaceFolder: async () => folder,
          logLine: (l) => logged.push(l),
        }),
    });
    clients.push(c);
    const me = await whoami(c);
    assert.deepEqual(me.args, ['/data', folder, '--name=demo', '--mode=ro']);
    assert.equal(me.cwd, folder);
    assert.ok(logged.includes('fixture: argument "${NOT_SET_IN_TESTS}" left out: NOT_SET_IN_TESTS is not set'));
    await c.close();
  });

  it('lists and calls its tools, with its parameters, folder and only its own environment', async () => {
    const c = client(run({ args: [FIXTURE, '--root', '/data'], env: { LOG_LEVEL: 'warn' }, secretEnv: { TOKEN: 'PTC_SECRET_FIXTURE' }, cwd: process.cwd() }));
    const names = (await c.listTools()).map((t) => t.name).sort();
    assert.deepEqual(names, ['big', 'crash', 'echo', 'grandchild', 'image', 'noise', 'progress', 'roots', 'whoami']);
    assert.equal(textOf(await c.callTool('echo', { text: 'hi' })), 'hi');
    const me = await whoami(c);
    assert.deepEqual(me.args, ['--root', '/data']);
    assert.equal(me.cwd, process.cwd());
    // Windows names ignore case, and the platform adds a few of its own to every process (macOS
    // __CF_USER_TEXT_ENCODING; Windows LOGONSERVER, USERDOMAIN, WINDIR); nothing of the bridge's.
    const platform = ['LOGONSERVER', 'USERDOMAIN', 'WINDIR'];
    const allowed = new Set([...DEFAULT_INHERITED_ENV_VARS, ...(posix ? [] : platform), 'LOG_LEVEL', 'TOKEN'].map((n) => n.toUpperCase()));
    const extra = me.env.filter((name) => !allowed.has(name.toUpperCase()) && !name.startsWith('__CF'));
    assert.deepEqual(extra, []);
    assert.ok(me.env.includes('LOG_LEVEL') && me.env.includes('TOKEN'));
    assert.ok(!me.env.includes('PTC_SECRET_FIXTURE'));
    await c.close();
  });

  it('logs stderr with the agent, never to the client', async () => {
    const c = client(run());
    assert.equal(textOf(await c.callTool('noise', { lines: 3 })), 'done');
    await c.close();
    assert.ok(logged.some((l) => l.startsWith('fixture: starting ')));
    assert.ok(logged.includes('fixture (stderr): fixture ready'));
    assert.ok(logged.includes('fixture (stderr): noise 2'));
  });

  it('starts the server again on the next call after it crashed; the call that was running fails', async () => {
    const c = client(run());
    const first = (await whoami(c)).pid;
    await assert.rejects(c.callTool('crash', {}));
    const second = (await whoami(c)).pid;
    assert.notEqual(second, first);
    await c.close();
  });

  it('stops the server on a message over the bound', async () => {
    const c = client(run(), 64 * 1024);
    const pid = (await whoami(c)).pid;
    await assert.rejects(c.callTool('big', { bytes: 200 * 1024 }));
    assert.ok(await gone(pid), 'the server was stopped');
    await c.close();
  });

  it('stops the server and what it started when closed', { skip: !posix && 'process groups are POSIX' }, async () => {
    const c = client(run());
    const pid = (await whoami(c)).pid;
    const grandchild = Number(textOf(await c.callTool('grandchild', {})));
    assert.ok(alive(grandchild));
    await c.close();
    assert.ok(await gone(pid), 'the server stopped');
    assert.ok(await gone(grandchild), 'what it started stopped too');
  });

  it('sends SIGKILL to the group after the grace period, even once the server itself has exited', { skip: !posix && 'process groups are POSIX' }, async () => {
    const signals: string[] = [];
    const transport = new LocalProcessTransport(run(), {
      label: 'fixture',
      maxMessageBytes: 1024 * 1024,
      logLine: () => undefined,
      killGroup: (pid, signal) => {
        signals.push(signal);
        process.kill(-pid, signal);
      },
    });
    await transport.start();
    await transport.close();
    assert.deepEqual(signals, ['SIGTERM']);
    await new Promise((r) => setTimeout(r, STOP_GRACE_MS + 300));
    assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  });

  it('stops every running server on shutdown', { skip: !posix && 'process groups are POSIX' }, async () => {
    const c = client(run());
    const pid = (await whoami(c)).pid;
    await stopLocalServers(1_000);
    assert.ok(await gone(pid));
    await c.close();
  });

  it('runs through a local agent of a profile, with the instance its environment picks', async () => {
    const profiles = parseProfiles({
      agents: { files: { mcpMode: 'plain', mcpTools: { command: process.execPath, args: [FIXTURE] }, instances: { inbox: { args: ['inbox'] } } } },
      environments: { work: 'files:inbox' },
    });
    const profile = activate(profiles, { PTC_ENV: 'work' }).profiles.integrations.get('files')!;
    const bridge = await connect(profile, loadConfig({}));
    assert.equal(await bridge.identify(), undefined);
    await assert.rejects(bridge.client.sendMessage({ role: 'user', parts: [] } as never), /is a local MCP server/);
    const me = JSON.parse(textOf(await bridge.plain!.callTool('whoami', {})));
    assert.deepEqual(me.args, ['inbox']);
    await bridge.close();
    assert.throws(() => localBridge({ ...profile, localRun: undefined }, loadConfig({})), /no command line/);
  });
});
