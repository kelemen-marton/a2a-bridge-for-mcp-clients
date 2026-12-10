/**
 * The profile file's entries are "integrations" (A2A agents, remote and local MCP servers); "agents", the name from
 * before, keeps working: as the key, the default file name and the CLI command.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { defaultProfilesFile } from '../src/config.ts';
import { addInstance, addLocalIntegration } from '../src/profile-edit.ts';
import { integrationsKey, parseProfiles } from '../src/profiles.ts';

const rovo = { rovo: { cardUrl: 'https://rovo.example.com/card.json', auth: { type: 'none' } } };

describe('integrations: the profile file key', () => {
  it('reads "integrations" and, from before the rename, "agents" the same way', () => {
    const current = parseProfiles({ integrations: rovo, environments: { work: 'rovo' } });
    const legacy = parseProfiles({ agents: rovo, environments: { work: 'rovo' } });
    assert.deepEqual([...current.integrations.keys()], ['rovo']);
    assert.deepEqual(current, legacy);
  });

  it('refuses both at once, and names the key the file uses in errors', () => {
    assert.throws(() => parseProfiles({ integrations: rovo, agents: rovo }), /both "integrations" and "agents"; keep one/);
    assert.throws(() => parseProfiles({ integrations: { rovo: { url: 'http://x.example/mcp' } } }), /^Error: Invalid profiles:\n {2}integrations\.rovo\.url: /);
    assert.throws(() => parseProfiles({ agents: { rovo: { url: 'http://x.example/mcp' } } }), /^Error: Invalid profiles:\n {2}agents\.rovo\.url: /);
    assert.throws(() => parseProfiles({}), /integrations: /);
  });

  it('is kept when the CLI edits the file, and new files get "integrations"', () => {
    const options = { env: {}, secretEnv: {}, rest: ['npx', '-y', 'server-fs'] };
    assert.equal(integrationsKey({}), 'integrations');
    const added = addLocalIntegration({}, 'files', options);
    assert.equal(added.what, 'integrations.files');
    assert.deepEqual(Object.keys(added.raw), ['integrations']);
    const legacy = addLocalIntegration({ agents: rovo }, 'files', options);
    assert.equal(legacy.what, 'agents.files');
    assert.deepEqual(Object.keys(legacy.raw as object), ['agents']);
    assert.deepEqual(Object.keys((legacy.raw as { agents: object }).agents), ['rovo', 'files']);
    const instance = addInstance(legacy.raw, 'files', 'inbox', { env: {}, secretEnv: {}, rest: ['/inbox'] });
    assert.equal(instance.what, 'agents.files.instances.inbox');
  });
});

describe('integrations: the default file', () => {
  const dir = join('/cfg', 'pro-tool-call');
  it('is integrations.json, or agents.json while only that one exists', () => {
    assert.equal(defaultProfilesFile(dir, () => false), join(dir, 'integrations.json'));
    assert.equal(defaultProfilesFile(dir, (p) => p === join(dir, 'agents.json')), join(dir, 'agents.json'));
    assert.equal(defaultProfilesFile(dir, () => true), join(dir, 'integrations.json'));
  });
});

describe('integrations: the CLI', () => {
  it('lists with "integrations" and with "agents"', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ptc-integrations-'));
    const file = join(dir, 'profiles.json');
    await writeFile(file, JSON.stringify({ integrations: { ...rovo, files: { mcpMode: 'plain', mcpTools: { command: 'npx', args: ['-y', 'server-fs'] } } } }));
    const env = { PATH: process.env['PATH'], HOME: dir, XDG_CONFIG_HOME: join(dir, 'cfg'), PTC_PROFILES: file, PTC_CREDENTIALS_DIR: join(dir, 'credentials'), PTC_LOCAL_SERVERS: '1' };
    const run = (...args: string[]) =>
      new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
        execFile(process.execPath, [fileURLToPath(new URL('../src/index.ts', import.meta.url)), ...args], { env }, (err, stdout, stderr) =>
          resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
        );
      });
    try {
      const current = await run('integrations');
      const legacy = await run('agents');
      assert.equal(current.code, 0, current.stderr);
      assert.match(current.stderr, /- rovo \(default\)/);
      assert.equal(current.stderr.match(/^- files:/gm)?.length, 1, 'a local server is listed once, under the local servers');
      assert.equal(current.stdout, '');
      assert.equal(legacy.stderr, current.stderr);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
