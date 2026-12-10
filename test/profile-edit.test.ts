/** `agents add` and `instances add`: changes to a profile file on disk, checked, confirmed and kept as a backup. */
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { stat as fsStat } from 'node:fs/promises';
import type { OwnershipDeps } from '../src/local.ts';
import { addInstance, addLocalIntegration, describeChange, editProfileFile, parseLocalOptions } from '../src/profile-edit.ts';

const posix = process.platform !== 'win32';
const ownership: OwnershipDeps = {
  stat: fsStat,
  uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
  platform: process.platform,
  env: { PTC_LOCAL_SERVERS: '1' },
};
const START = {
  agents: { rovo: { preset: 'rovo' } },
  environments: { work: 'rovo' },
};

let dir: string;
let file: string;
const shown: string[] = [];
const edit = (args: string[], kind: 'agents' | 'instances', answer = true) => {
  const { positional, options } = parseLocalOptions(args, kind);
  const [agent, name] = positional;
  return editProfileFile(file, (raw) => (kind === 'agents' ? addLocalIntegration(raw, agent!, options) : addInstance(raw, agent!, name, options)), {
    yes: options.yes ?? false,
    ownership,
    show: (t) => shown.push(t),
    confirm: async () => answer,
  });
};
const read = async (): Promise<Record<string, any>> => JSON.parse(await readFile(file, 'utf8'));

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ptc-edit-'));
  file = join(dir, 'agents.json');
});
beforeEach(async () => {
  shown.length = 0;
  await writeFile(file, JSON.stringify(START), { mode: 0o600 });
  await chmod(file, 0o600);
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('profile edits: options', () => {
  it('keeps everything after -- as given', () => {
    const { positional, options } = parseLocalOptions(
      ['filesystem', '--description', 'Local files.', '--var', 'A=1=2', '--secret-var', 'T=PTC_SECRET_T', '--cwd', '~/w', '--', 'npx', '--yes', '-y', 'a b'],
      'agents',
    );
    assert.deepEqual(positional, ['filesystem']);
    assert.deepEqual(options, { description: 'Local files.', env: { A: '1=2' }, secretEnv: { T: 'PTC_SECRET_T' }, cwd: '~/w', rest: ['npx', '--yes', '-y', 'a b'] });
  });

  it('refuses unknown or misplaced options', () => {
    assert.throws(() => parseLocalOptions(['x', '--bogus'], 'agents'), /Unknown option --bogus/);
    assert.throws(() => parseLocalOptions(['x', '--environment', 'e'], 'agents'), /--environment is for instances add/);
    assert.throws(() => parseLocalOptions(['x', 'y', '--description', 'd'], 'instances'), /--description is for integrations add/);
    assert.throws(() => parseLocalOptions(['x', '--var', 'NOEQUALS'], 'agents'), /--var takes NAME=value/);
    assert.throws(() => parseLocalOptions(['x', '--cwd'], 'agents'), /--cwd needs a value/);
  });
});

describe('profile edits: agents add', () => {
  it('adds a local agent after confirmation, keeping a backup and the mode', async () => {
    assert.equal(await edit(['filesystem', '--description', 'Local files.', '--', 'npx', '-y', '@modelcontextprotocol/server-filesystem'], 'agents'), true);
    const written = await read();
    assert.deepEqual(written.agents.filesystem, {
      mcpMode: 'plain',
      description: 'Local files.',
      mcpTools: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'] },
    });
    assert.deepEqual(written.agents.rovo, { preset: 'rovo' });
    assert.deepEqual(JSON.parse(await readFile(`${file}.bak`, 'utf8')), START);
    if (posix) assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.match(shown[0]!, /agents\.filesystem:\n {2}\(new\)/);
  });

  it('writes nothing when the user says no', async () => {
    assert.equal(await edit(['filesystem', '--', 'npx'], 'agents', false), false);
    assert.deepEqual(await read(), START);
    assert.ok(shown.includes('Nothing was written.'));
  });

  it('refuses an existing name without --replace, and keeps its instances with it', async () => {
    await edit(['filesystem', '--yes', '--', 'npx'], 'agents');
    await edit(['filesystem', 'inbox', '--yes', '--', '~/Downloads'], 'instances');
    await assert.rejects(edit(['filesystem', '--yes', '--', 'node'], 'agents'), /already exists; pass --replace/);
    await edit(['filesystem', '--replace', '--yes', '--', 'node', 'server.js'], 'agents');
    const fsAgent = (await read()).agents.filesystem;
    assert.deepEqual(fsAgent.mcpTools, { command: 'node', args: ['server.js'] });
    assert.deepEqual(fsAgent.instances, { inbox: { args: ['~/Downloads'] } });
  });

  it('checks the whole file with the server schema before writing', async () => {
    await assert.rejects(edit(['filesystem', '--yes', '--secret-var', 'T=AWS_SECRET', '--', 'npx'], 'agents'), /PTC_SECRET_\*/);
    await assert.rejects(edit(['filesystem', '--yes', '--cwd', 'relative', '--', 'npx'], 'agents'), /absolute path/);
    await assert.rejects(edit(['filesystem', '--yes'], 'agents'), /Give the command after --/);
    assert.deepEqual(await read(), START);
  });

  it('refuses a profile file other users can change', { skip: !posix && 'file modes are POSIX' }, async () => {
    await chmod(file, 0o666);
    await assert.rejects(edit(['filesystem', '--yes', '--', 'npx'], 'agents'), /Not changing .*other users can change the profile file/);
  });

  it('refuses a missing profile file', async () => {
    await rm(file);
    await assert.rejects(edit(['filesystem', '--yes', '--', 'npx'], 'agents'), /There is no profile file .*"init" writes a starter one/);
  });
});

describe('profile edits: instances add', () => {
  beforeEach(async () => {
    await edit(['filesystem', '--yes', '--', 'npx', '-y', '@modelcontextprotocol/server-filesystem'], 'agents');
  });

  it('adds a named instance', async () => {
    await edit(['filesystem', 'inbox', '--no-inherit-args', '--var', 'X=1', '--yes', '--', '-y', 'pkg@1.0.0', '~/Downloads'], 'instances');
    assert.deepEqual((await read()).agents.filesystem.instances, { inbox: { args: ['-y', 'pkg@1.0.0', '~/Downloads'], inheritArgs: false, env: { X: '1' } } });
    await assert.rejects(edit(['filesystem', 'inbox', '--yes', '--', 'x'], 'instances'), /already has an instance inbox; pass --replace/);
  });

  it("adds an environment's own instance, turning a string environment into an object", async () => {
    await edit(['filesystem', '--environment', 'work', '--yes', '--', '~/Projects/forge'], 'instances');
    assert.deepEqual((await read()).environments.work, { select: 'rovo, filesystem', instances: { filesystem: { args: ['~/Projects/forge'] } } });
    await assert.rejects(edit(['filesystem', '--environment', 'work', '--yes', '--', 'x'], 'instances'), /already has its own instance of filesystem/);
    await edit(['filesystem', '--environment', 'work', '--replace', '--yes', '--', 'y'], 'instances');
    assert.deepEqual((await read()).environments.work, { select: 'rovo, filesystem', instances: { filesystem: { args: ['y'] } } });
    await edit(['filesystem', '--environment', 'fresh', '--yes'], 'instances');
    assert.deepEqual((await read()).environments.fresh, { select: 'filesystem', instances: { filesystem: {} } });
  });

  it('refuses what the server would refuse', async () => {
    await assert.rejects(edit(['rovo', 'x', '--yes', '--', 'a'], 'instances'), /instances are for local servers/);
    await assert.rejects(edit(['nobody', 'x', '--yes'], 'instances'), /no integration nobody .*integrations add first/);
    await assert.rejects(edit(['filesystem', 'Bad', '--yes'], 'instances'), /instance name "Bad"/);
    await assert.rejects(edit(['filesystem', '--yes'], 'instances'), /either an instance name or --environment/);
    await assert.rejects(edit(['filesystem', '--environment', 'all', '--yes'], 'instances'), /"all" is reserved/);
    // An environment that already picks a named instance can't also have its own.
    await edit(['filesystem', 'inbox', '--yes'], 'instances');
    await writeFile(file, JSON.stringify({ ...(await read()), environments: { work: 'filesystem:inbox' } }));
    await assert.rejects(edit(['filesystem', '--environment', 'work', '--yes'], 'instances'), /selects filesystem:inbox and also sets instances\.filesystem/);
  });
});

describe('profile edits: showing a change', () => {
  it('shows before and after', () => {
    const text = describeChange('/p/agents.json', { raw: {}, what: 'environments.work', before: 'rovo', after: { select: 'rovo, fs' } });
    assert.equal(text, 'In /p/agents.json, environments.work:\n  before:\n    "rovo"\n  after:\n    {\n      "select": "rovo, fs"\n    }');
  });
});
