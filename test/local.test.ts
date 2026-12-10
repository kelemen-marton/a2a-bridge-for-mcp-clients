/**
 * Local stdio MCP servers, step 1 (docs/design/local-stdio-servers.md): the profile schema, instances per
 * environment, which profile files may start programs, and the environment a server gets. No process runs here.
 */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DEFAULT_INHERITED_ENV_VARS } from '@modelcontextprotocol/sdk/client/stdio.js';
import { activate, checkEnvironments, describeLocalServers } from '../src/activation.ts';
import { childEnvironment, describeRun, expandHome, fillPlaceholders, fillRun, localRun, placeholderProblem, workspaceFolderFrom, localServersRefused, shownArgs, type LocalRun, type OwnershipDeps } from '../src/local.ts';
import { checkLocalServers, parseProfiles, userSitesRefused, type Profiles } from '../src/profiles.ts';

const fs = { mcpMode: 'plain', mcpTools: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'] } };
const remote = { mcpMode: 'plain', auth: { type: 'none' }, mcpTools: { url: 'https://mon.example.com/mcp' } };

const withInstances = (environments: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Profiles =>
  parseProfiles({
    agents: {
      filesystem: {
        ...fs,
        instances: { inbox: { args: ['/Users/me/Downloads'] }, pinned: { args: ['-y', 'server-fs@1.0.0', '/data'], inheritArgs: false } },
        ...extra,
      },
      thinking: { mcpMode: 'plain', tags: ['tools'], mcpTools: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-sequential-thinking'] } },
      mon: remote,
    },
    environments,
  });

const run = (profiles: Profiles, agent: string): LocalRun | undefined => profiles.integrations.get(agent)?.localRun;

describe('local servers: profile schema', () => {
  it('accepts a local server and keeps its command, parameters and environment', () => {
    const p = parseProfiles({
      agents: { filesystem: { ...fs, mcpTools: { ...fs.mcpTools, env: { LOG_LEVEL: 'warn' }, secretEnv: { TOKEN: 'PTC_SECRET_FS' }, cwd: '~/work' } } },
    }).integrations.get('filesystem')!;
    assert.deepEqual(p.local, { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'], env: { LOG_LEVEL: 'warn' }, secretEnv: { TOKEN: 'PTC_SECRET_FS' }, cwd: '~/work' });
    assert.equal(p.mcpTools, undefined);
    assert.equal(p.mcpMode, 'plain');
    assert.deepEqual(p.auth, { type: 'none' });
  });

  for (const [name, agent, error] of [
    ['url and command', { mcpMode: 'plain', mcpTools: { url: 'https://x.example/mcp', command: 'npx' } }, /exclude each other/],
    ['neither url nor command', { mcpMode: 'plain', mcpTools: { args: ['x'] } }, /needs url \(a remote MCP server\) or command/],
    ['A2A tool names on a local server', { mcpMode: 'plain', mcpTools: { command: 'npx', toolPrefix: 'x-' } }, /mcpTools.toolPrefix only applies to a remote MCP server/],
    ['parameters on a remote server', { mcpMode: 'plain', auth: { type: 'none' }, mcpTools: { url: 'https://x.example/mcp', args: ['a'] } }, /mcpTools.args only applies to a local server/],
    ['A2A mode', { mcpTools: { command: 'npx' } }, /needs "mcpMode": "plain"/],
    ['auth', { ...fs, auth: { type: 'none' } }, /auth doesn't apply to a local server/],
    ['sites and fan-out', { ...fs, sites: { a: {} }, fanOut: false }, /sites, fanOut don't apply to a local server/],
    ['defaultSite', { ...fs, defaultSite: 'a' }, /defaultSite doesn't apply/],
    ['instances on a remote server', { ...remote, instances: { a: {} } }, /instances are for local servers/],
    ['roots on a remote server', { ...remote, relay: { roots: true } }, /relay.roots is for local servers/],
    ['a relative working folder', { ...fs, mcpTools: { command: 'npx', cwd: 'work' } }, /must be an absolute path/],
    ['a secret from any variable', { ...fs, mcpTools: { command: 'npx', secretEnv: { TOKEN: 'AWS_SECRET_ACCESS_KEY' } } }, /PTC_SECRET_\*/],
    ['a bad variable name', { ...fs, mcpTools: { command: 'npx', env: { 'A-B': 'x' } } }, /env.A-B: Invalid key in record/],
    ['a NUL in a parameter', { ...fs, mcpTools: { command: 'npx', args: ['a\0b'] } }, /NUL/],
    ['a bad instance name', { ...fs, instances: { Inbox: {} } }, /instance name "Inbox"/],
    ['an unknown instance field', { ...fs, instances: { inbox: { command: 'sh' } } }, /Unrecognized key|unrecognized/i],
  ] as const) {
    it(`refuses ${name}`, () => {
      assert.throws(() => parseProfiles({ agents: { filesystem: agent } }), error);
    });
  }

  for (const [name, agent, error] of [
    ['a secret in a placeholder', { ...fs, mcpTools: { command: 'npx', args: ['--token=${PTC_SECRET_TOKEN}'] } }, /secrets go in secretEnv/],
    ['an old-style secret in a placeholder', { ...fs, mcpTools: { command: 'npx', env: { T: '${a2a_bridge_secret_x}' } } }, /secrets go in secretEnv/],
    ['an unclosed placeholder', { ...fs, mcpTools: { command: 'npx', args: ['${HOME'] } }, /without a closing/],
    ['a placeholder that is not a name', { ...fs, mcpTools: { command: 'npx', args: ['${1x}'] } }, /which is not/],
    ['a relative working folder', { ...fs, mcpTools: { command: 'npx', cwd: 'work' } }, /absolute path/],
  ] as const) {
    it(`refuses ${name}`, () => {
      assert.throws(() => parseProfiles({ agents: { filesystem: agent } }), error);
    });
  }

  it('takes placeholders in parameters, variables and the working folder', () => {
    const p = parseProfiles({
      agents: { filesystem: { ...fs, mcpTools: { command: 'npx', args: ['~/Documents', '${workspaceFolder}'], env: { ROOT: '${CLAUDE_PROJECT_DIR:-/tmp}' }, cwd: '${workspaceFolder}' } } },
    });
    assert.equal(p.integrations.get('filesystem')!.local!.cwd, '${workspaceFolder}');
  });

  it('allows roots on a local server', () => {
    const p = parseProfiles({ agents: { filesystem: { ...fs, relay: { roots: true } } } }).integrations.get('filesystem')!;
    assert.deepEqual(p.relay, { roots: true });
  });

  it('caps the instances', () => {
    const instances = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`i${i}`, {}]));
    assert.throws(() => parseProfiles({ agents: { filesystem: { ...fs, instances } } }), /at most 20 instances/);
  });

  it('still needs distinct tool prefixes among local and remote agents', () => {
    assert.throws(
      () => parseProfiles({ agents: { filesystem: fs, mon: { ...remote, forwardedTools: { prefix: 'filesystem' } } } }),
      /both name their forwarded tools filesystem__<tool>/,
    );
  });

  it('refuses sites added by the user for a local server', () => {
    assert.match(userSitesRefused(withInstances().integrations.get('filesystem')!)!, /is a local server/);
  });
});

describe('local servers: environments', () => {
  it('reads string and object environments alike', () => {
    const p = withInstances({ plain: 'thinking', own: { select: 'filesystem', instances: { filesystem: { args: ['/a'] } } } });
    assert.deepEqual(p.environments, { plain: 'thinking', own: 'filesystem' });
    assert.deepEqual(p.environmentInstances, { own: { filesystem: { args: ['/a'] } } });
  });

  it('refuses an environment instance for an unknown or remote agent', () => {
    assert.throws(() => withInstances({ e: { select: 'mon', instances: { nope: {} } } }), /instances.nope, but there is no agent nope/);
    assert.throws(() => withInstances({ e: { select: 'mon', instances: { mon: {} } } }), /agent mon is not a local server/);
  });

  it("runs the agent's own parameters without an environment", () => {
    const a = activate(withInstances(), {});
    assert.deepEqual(run(a.profiles, 'filesystem'), {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem'],
      env: {},
      secretEnv: {},
      source: 'agent',
    });
    assert.equal(a.profiles.integrations.get('mon')!.localRun, undefined);
  });

  it('runs a named instance an environment selects, adding its parameters', () => {
    const a = activate(withInstances({ work: 'filesystem:inbox, mon' }), { PTC_ENV: 'work' });
    assert.deepEqual([...a.profiles.integrations.keys()], ['filesystem', 'mon']);
    assert.deepEqual(run(a.profiles, 'filesystem'), {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '/Users/me/Downloads'],
      env: {},
      secretEnv: {},
      instance: 'inbox',
      source: 'named',
    });
  });

  it('replaces the parameters with inheritArgs: false', () => {
    const a = activate(withInstances({ work: 'filesystem:Pinned' }), { PTC_ENV: 'work' });
    assert.deepEqual(run(a.profiles, 'filesystem')!.args, ['-y', 'server-fs@1.0.0', '/data']);
  });

  it("runs the environment's own instance, merging environment variables and replacing the folder", () => {
    const p = withInstances(
      { forge: { select: 'filesystem, thinking', instances: { filesystem: { args: ['/forge'], env: { B: '2' }, secretEnv: { T: 'PTC_SECRET_T' }, cwd: '/forge' } } } },
      { mcpTools: { ...fs.mcpTools, env: { A: '1', B: '1' }, cwd: '/home' } },
    );
    const a = activate(p, { PTC_ENV: 'forge' });
    assert.deepEqual(run(a.profiles, 'filesystem'), {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '/forge'],
      env: { A: '1', B: '2' },
      secretEnv: { T: 'PTC_SECRET_T' },
      cwd: '/forge',
      source: 'environment',
    });
    assert.equal(run(a.profiles, 'thinking')!.source, 'agent');
  });

  it('selects local servers by tag and leaves them out with !agent', () => {
    assert.deepEqual([...activate(withInstances({ t: 'tag:tools' }), { PTC_ENV: 't' }).profiles.integrations.keys()], ['thinking']);
    assert.deepEqual([...activate(withInstances({ t: 'tag:tools, mon, !thinking' }), { PTC_ENV: 't' }).profiles.integrations.keys()], ['mon']);
  });

  it('warns about an unknown instance, as about any selector that matches nothing', () => {
    const a = activate(withInstances({ work: 'filesystem:nope, mon' }), { PTC_ENV: 'work' });
    assert.deepEqual([...a.profiles.integrations.keys()], ['mon']);
    assert.match(a.warnings[0]!, /"filesystem:nope" matches no instance of filesystem \(it has: inbox, pinned\)/);
  });

  for (const [name, environments, error] of [
    ['two named instances', { work: 'filesystem:inbox, filesystem:pinned' }, /selects filesystem:inbox and filesystem:pinned; a local server runs one instance/],
    ['a named instance and its own', { work: { select: 'filesystem:inbox', instances: { filesystem: { args: ['/x'] } } } }, /selects filesystem:inbox and also sets instances.filesystem/],
    ['its own instance for an agent it leaves out', { work: { select: 'mon', instances: { filesystem: { args: ['/x'] } } } }, /sets instances.filesystem, but doesn't select filesystem/],
    ['an excluded instance', { work: 'filesystem, !filesystem:inbox' }, /leave it out as a whole with "!filesystem"/],
  ] as const) {
    it(`refuses an environment with ${name}, and loads nothing in it`, () => {
      const p = withInstances(environments);
      assert.throws(() => checkEnvironments(p, 'agents.json'), new RegExp(`Invalid agents.json: environment work: .*${error.source}`));
      const a = activate(p, { PTC_ENV: 'work' });
      assert.equal(a.profiles.integrations.size, 0);
      assert.match(a.disabled!, error);
    });
  }

  it('lists each local server per environment, without environment values', () => {
    const p = withInstances(
      { work: 'filesystem:inbox, thinking', forge: { select: 'filesystem', instances: { filesystem: { args: ['/my forge'], env: { SECRET_LOOKING: 'value' } } } } },
      { description: 'Local files.' },
    );
    assert.equal(
      describeLocalServers(p),
      [
        'Local servers (stdio):',
        '- filesystem: Local files.',
        "  without PTC_ENV or with PTC_ENV=all: npx -y @modelcontextprotocol/server-filesystem (the agent's own parameters)",
        '  work: npx -y @modelcontextprotocol/server-filesystem /Users/me/Downloads (instance inbox)',
        `  forge: npx -y @modelcontextprotocol/server-filesystem "/my forge" (with SECRET_LOOKING set) (the environment's own instance)`,
        '- thinking: local MCP server',
        "  without PTC_ENV or with PTC_ENV=all: npx -y @modelcontextprotocol/server-sequential-thinking (the agent's own parameters)",
        "  work: npx -y @modelcontextprotocol/server-sequential-thinking (the agent's own parameters)",
      ].join('\n'),
    );
    assert.equal(describeLocalServers(parseProfiles({ agents: { mon: remote } })), undefined);
    // With a default environment, PTC_ENV=all is the only way to run the agent's own parameters.
    assert.equal(
      describeLocalServers(withInstances({ default: 'filesystem:inbox' })),
      [
        'Local servers (stdio):',
        '- filesystem: local MCP server',
        '  default: npx -y @modelcontextprotocol/server-filesystem /Users/me/Downloads (instance inbox)',
        "  PTC_ENV=all: npx -y @modelcontextprotocol/server-filesystem (the agent's own parameters)",
        '- thinking: local MCP server',
        "  PTC_ENV=all: npx -y @modelcontextprotocol/server-sequential-thinking (the agent's own parameters)",
      ].join('\n'),
    );
  });
});

describe('local servers: command lines', () => {
  it('expands ~ only at the start', () => {
    assert.equal(expandHome('~', '/home/me'), '/home/me');
    assert.equal(expandHome('~/Projects', '/home/me'), join('/home/me', 'Projects'));
    assert.equal(expandHome('~other/x', '/home/me'), '~other/x');
    assert.equal(expandHome('a/~/b', '/home/me'), 'a/~/b');
    assert.equal(expandHome('--root=~/x', '/home/me'), '--root=~/x');
  });

  it('expands the command, parameters and folder of a run', () => {
    const r = localRun({ command: '~/bin/server', args: ['~/data'], env: {}, secretEnv: {}, cwd: '~' }, { args: ['~/more'] }, 'environment', undefined, '/home/me');
    const home = (rest: string): string => join('/home/me', rest);
    assert.deepEqual(r, { command: home('bin/server'), args: [home('data'), home('more')], env: {}, secretEnv: {}, cwd: '/home/me', source: 'environment' });
  });

  it('hides likely credentials in the command line shown', () => {
    assert.deepEqual(
      shownArgs(['postgresql://user:s3cret@db:5432/app', '--token', 'abc', '--api-key=xyz', '--client-secret', 's', '--root', '~/p', '--keep-alive', 'on', 'https://h/x@y', '--password', '--next']),
      ['postgresql://***@db:5432/app', '--token', '***', '--api-key=***', '--client-secret', '***', '--root', '~/p', '--keep-alive', 'on', 'https://h/x@y', '--password', '--next'],
    );
    assert.equal(describeRun({ command: 'srv', args: ['--db=mysql://root:pw@h/x', '--auth-token', 't'], env: {}, secretEnv: {}, source: 'agent' }), 'srv --db=mysql://***@h/x --auth-token ***');
  });

  it('quotes parameters with spaces and names environment variables without their values', () => {
    const r: LocalRun = { command: 'srv', args: ['a b', '', 'c'], env: { A: 'x' }, secretEnv: { T: 'PTC_SECRET_T' }, cwd: '/w', source: 'agent' };
    assert.equal(describeRun(r), 'srv "a b" "" c (in /w) (with A, T set)');
  });
});

describe('local servers: the environment a server starts with', () => {
  const r: LocalRun = { command: 'srv', args: [], env: { LOG_LEVEL: 'warn' }, secretEnv: { TOKEN: 'PTC_SECRET_FS' }, source: 'agent' };

  it('passes only the default variables, its own, and its secrets', () => {
    // The defaults differ by platform (HOME and USER here, APPDATA and others on Windows): give each a value.
    const defaults = Object.fromEntries(DEFAULT_INHERITED_ENV_VARS.map((name) => [name, `value of ${name}`]));
    const env = childEnvironment(r, {
      ...defaults,
      PTC_SECRET_FS: 's3cret',
      PTC_SECRET_OTHER: 'not for it',
      AWS_SECRET_ACCESS_KEY: 'no',
      GITHUB_TOKEN: 'no',
      PTC_ENV: 'work',
    });
    assert.deepEqual(env, { ...defaults, LOG_LEVEL: 'warn', TOKEN: 's3cret' });
  });

  it('skips default variables that look like shell functions', () => {
    const name = DEFAULT_INHERITED_ENV_VARS[0]!;
    assert.equal(childEnvironment({ ...r, secretEnv: {} }, { [name]: '() { :; }' })[name], undefined);
  });

  it('fails when a secret is not set', () => {
    assert.throws(() => childEnvironment(r, { PATH: '/usr/bin' }), /PTC_SECRET_FS is not set \(needed for TOKEN\)/);
  });
});

describe('local servers: which profile files may start programs', () => {
  const me = 501;
  type Entry = { uid: number; mode: number; ino?: number; dev?: number };
  // Folders not listed are system folders: root's, writable only by root.
  const deps = (files: Record<string, Entry | Error>, extra: Partial<OwnershipDeps> = {}): OwnershipDeps => ({
    stat: async (path) => {
      const entry = files[path] ?? (path.endsWith('.json') ? undefined : { uid: 0, mode: 0o40755 });
      if (!entry) throw new Error(`unexpected stat of ${path}`);
      if (entry instanceof Error) throw entry;
      return entry;
    },
    uid: me,
    platform: 'darwin',
    env: {},
    ...extra,
  });
  const file = '/home/me/.config/pro-tool-call/agents.json';
  const dir = '/home/me/.config/pro-tool-call';
  const mine = { [file]: { uid: me, mode: 0o100644 }, [dir]: { uid: me, mode: 0o40700 } };

  it('allows a file and folder only the user can change', async () => {
    assert.equal(await localServersRefused(file, deps(mine)), undefined);
    assert.equal(await localServersRefused(file, deps({ ...mine, [dir]: { uid: 0, mode: 0o40755 } })), undefined);
  });

  for (const [name, files, reason] of [
    ["another user's file", { ...mine, [file]: { uid: 0, mode: 0o100644 } }, /the profile file \(.*\) belongs to another user/],
    ['a group-writable file', { ...mine, [file]: { uid: me, mode: 0o100664 } }, /other users can change the profile file/],
    ['a world-writable folder', { ...mine, [dir]: { uid: me, mode: 0o40777 } }, /other users can change the folder \/home\/me\/.config\/pro-tool-call, which holds the profile file/],
    ["another user's folder", { ...mine, [dir]: { uid: 502, mode: 0o40755 } }, /the folder \/home\/me\/.config\/pro-tool-call, which holds the profile file .* belongs to another user/],
    ['a group-writable folder further up', { ...mine, '/home/me': { uid: me, mode: 0o40775 } }, /other users can change the folder \/home\/me,/],
    ["another user's folder further up", { ...mine, '/home': { uid: 502, mode: 0o40755 } }, /the folder \/home, which holds/],
    ['a file that cannot be checked', { ...mine, [file]: new Error('EACCES') }, /can't be checked: EACCES/],
  ] as const) {
    it(`refuses ${name}`, async () => {
      assert.match((await localServersRefused(file, deps(files)))!, reason);
    });
  }

  it('allows a sticky folder others may write to, like /tmp', async () => {
    assert.equal(await localServersRefused(file, deps({ ...mine, '/home': { uid: 0, mode: 0o41777 } })), undefined);
  });

  it('checks the folders of the real file, for a symlinked profile file', async () => {
    const real = '/team/shared/agents.json';
    const link = deps({ [real]: { uid: me, mode: 0o100600 }, '/team/shared': { uid: me, mode: 0o40775 } }, { realpath: async () => real });
    assert.match((await localServersRefused(file, link, { uid: me, mode: 0o100600 }))!, /other users can change the folder \/team\/shared,/);
  });

  it('refuses a file replaced between reading and checking', async () => {
    const files = { ...mine, [file]: { uid: me, mode: 0o100644, ino: 2, dev: 1 } };
    const withReal = deps(files, { realpath: async (p) => p });
    assert.equal(await localServersRefused(file, withReal, { uid: me, mode: 0o100644, ino: 2, dev: 1 }), undefined);
    assert.match((await localServersRefused(file, withReal, { uid: me, mode: 0o100644, ino: 9, dev: 1 }))!, /was replaced while it was read/);
  });

  it('checks the file as it was read, not as it is now', async () => {
    assert.match((await localServersRefused(file, deps(mine), { uid: 502, mode: 0o100644 }))!, /belongs to another user/);
  });

  it('needs PTC_LOCAL_SERVERS=1 on Windows', async () => {
    const win = { platform: 'win32' as const, uid: undefined };
    assert.match((await localServersRefused(file, deps({}, win)))!, /only when PTC_LOCAL_SERVERS=1 is set/);
    assert.equal(await localServersRefused(file, deps({}, { ...win, env: { PTC_LOCAL_SERVERS: '1' } })), undefined);
    assert.equal(await localServersRefused(file, deps({}, { ...win, env: { A2A_BRIDGE_LOCAL_SERVERS: 'true' } })), undefined);
  });

  it('leaves out the local servers of a refused file, with the reason, and keeps the others', async () => {
    const p = withInstances({ forge: { select: 'filesystem, mon', instances: { filesystem: { args: ['/x'] } } } });
    const checked = await checkLocalServers(p, file, deps({ ...mine, [file]: { uid: me, mode: 0o100666 } }));
    assert.deepEqual([...checked.integrations.keys()], ['mon']);
    assert.deepEqual(checked.environmentInstances, { forge: {} });
    assert.match(checked.localServersSkipped!, /^the local servers filesystem, thinking are left out: other users can change the profile file/);
    // The environment still loads what is left; its selector for the local server matches nothing.
    const a = activate(checked, { PTC_ENV: 'forge' });
    assert.deepEqual([...a.profiles.integrations.keys()], ['mon']);
    assert.equal(a.disabled, undefined);
  });

  it("doesn't check the file when it has no local servers", async () => {
    const p = parseProfiles({ agents: { mon: remote } });
    assert.equal(await checkLocalServers(p, file, deps({})), p);
  });
});

describe('local servers: roots', () => {
  it('declares roots only to a local server that opts in, and only when the client has them', async () => {
    const { siteCapabilities } = await import('../src/plain.ts');
    const p = parseProfiles({
      agents: { opted: { ...fs, relay: { roots: true } }, plainfs: fs, mon: remote },
    });
    const client = { roots: { listChanged: true } };
    assert.deepEqual(siteCapabilities(client, p.integrations.get('opted')!), { roots: { listChanged: true } });
    assert.deepEqual(siteCapabilities({}, p.integrations.get('opted')!), {});
    assert.deepEqual(siteCapabilities(client, p.integrations.get('plainfs')!), {});
    assert.deepEqual(siteCapabilities(client, p.integrations.get('mon')!), {});
  });
});

describe('local servers: placeholders', () => {
  const base: LocalRun = { command: 'npx', args: [], env: {}, secretEnv: {}, source: 'agent' };

  it('finds the problems of a value', () => {
    assert.equal(placeholderProblem('plain'), undefined);
    assert.equal(placeholderProblem('${A}/${B:-x}/$${literal}'), undefined);
    assert.match(placeholderProblem('${A')!, /closing/);
    assert.match(placeholderProblem('${}')!, /which is not/);
    assert.match(placeholderProblem('${PTC_SECRET_X}')!, /secretEnv/);
    assert.match(placeholderProblem('${A:-${workspaceFolder}}')!, /another placeholder/);
  });

  it('fills variables, fallbacks, the workspace folder and $${', () => {
    const env = { A: 'a', EMPTY: '' };
    assert.deepEqual(fillPlaceholders('${A}-${B:-b}-$${C}', env, undefined), { value: 'a-b-${C}' });
    assert.deepEqual(fillPlaceholders('${EMPTY:-e}', env, undefined), { value: 'e' });
    assert.deepEqual(fillPlaceholders('x${EMPTY}', env, undefined), { unset: 'EMPTY' });
    assert.deepEqual(fillPlaceholders('${workspaceFolder}', { workspaceFolder: '/env' }, '/w'), { value: '/w' });
    assert.deepEqual(fillPlaceholders('${workspaceFolder}', { workspaceFolder: '/env' }, undefined), { unset: 'workspaceFolder' });
    assert.deepEqual(fillPlaceholders('${workspaceFolder:-/none}', {}, undefined), { value: '/none' });
    assert.throws(() => fillPlaceholders('${PTC_SECRET_X}', { PTC_SECRET_X: 's' }, undefined), /secretEnv/);
  });

  it('leaves out arguments, variables and a folder whose placeholder is unset, with notes', () => {
    const { run, notes } = fillRun({ ...base, args: ['/a', '${workspaceFolder}', '${NOPE}'], env: { KEEP: '${A}', DROP: '${NOPE}' }, cwd: '${workspaceFolder}' }, { A: '1' }, undefined);
    assert.deepEqual(run.args, ['/a']);
    assert.deepEqual(run.env, { KEEP: '1' });
    assert.equal(run.cwd, undefined);
    assert.deepEqual(notes, [
      'argument "${workspaceFolder}" left out: the client gave no workspace folder',
      'argument "${NOPE}" left out: NOPE is not set',
      'variable DROP left out: NOPE is not set',
      'working folder "${workspaceFolder}" left out: the client gave no workspace folder',
    ]);
    assert.equal(fillRun({ ...base, cwd: '${workspaceFolder}' }, {}, '/w').run.cwd, '/w');
    assert.throws(() => fillRun({ ...base, cwd: '${REL}' }, { REL: 'relative' }, undefined), /not an absolute path/);
  });

  it('takes the workspace folder from the first file root that is neither the disk nor the home folder', () => {
    const win = process.platform === 'win32';
    const root = win ? 'file:///C:/work/proj' : 'file:///work/proj';
    const path = win ? 'C:\\work\\proj' : '/work/proj';
    const home = win ? 'C:\\Users\\me' : '/home/me';
    const homeUri = win ? 'file:///C:/Users/me/' : 'file:///home/me/';
    assert.equal(workspaceFolderFrom(['https://example.com/x', root], home), path);
    // Not the whole disk or the home folder: the next root, if any.
    assert.equal(workspaceFolderFrom([win ? 'file:///C:/' : 'file:///', homeUri, root], home), path);
    assert.equal(workspaceFolderFrom([homeUri], home), undefined);
    // Never the folder the bridge runs in.
    assert.equal(workspaceFolderFrom([], home), undefined);
    assert.equal(workspaceFolderFrom(undefined, home), undefined);
    if (win) assert.equal(workspaceFolderFrom(['file://server/share/proj'], home), undefined);
  });
});
