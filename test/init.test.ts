/**
 * `a2a-bridge init`: a starter profile file with the Rovo agent and the terminal clients list, written
 * only when the user asks and never over an existing file.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { initProfiles, starterProfiles } from '../src/init.ts';
import { loadProfiles } from '../src/profiles.ts';

describe('a2a-bridge init', () => {
  it('writes a starter file the bridge loads: Rovo, and the terminal clients list', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'a2a-init-'));
    try {
      const file = join(dir, 'config', 'agents.json');
      await initProfiles(file);
      assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), starterProfiles());
      const profiles = await loadProfiles(file);
      assert.deepEqual([...profiles.integrations.keys()], ['rovo']);
      assert.equal(profiles.defaultAgent, 'rovo');
      assert.deepEqual(profiles.terminalClients, ['claude-code', 'codex', 'gemini-cli', 'qwen-code', 'opencode', 'crush', 'aider', 'cursor-agent']);
      if (process.platform !== 'win32') assert.equal((await stat(join(dir, 'config'))).mode & 0o777, 0o700);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('never overwrites a profile file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'a2a-init-'));
    try {
      const file = join(dir, 'agents.json');
      await writeFile(file, '{"agents":{"mine":{"preset":"rovo"}}}');
      await assert.rejects(initProfiles(file), /already exists; init never overwrites a profile file/);
      assert.equal(await readFile(file, 'utf8'), '{"agents":{"mine":{"preset":"rovo"}}}');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('runs from the command line, writing to stderr only', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'a2a-init-cli-'));
    const env = { PATH: process.env['PATH'], HOME: dir, XDG_CONFIG_HOME: join(dir, 'cfg'), A2A_BRIDGE_CREDENTIALS_DIR: join(dir, 'credentials') };
    const run = (...args: string[]) =>
      new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
        execFile(process.execPath, [fileURLToPath(new URL('../src/index.ts', import.meta.url)), ...args], { env }, (err, stdout, stderr) =>
          resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
        );
      });
    try {
      const file = join(dir, 'cfg', 'pro-tool-call', 'integrations.json');
      const first = await run('init');
      assert.equal(first.code, 0, first.stderr);
      assert.equal(first.stdout, '', 'stdout stays empty');
      assert.match(first.stderr, /Wrote .*integrations\.json: the Rovo agent and the terminal clients/);
      assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), starterProfiles());
      const again = await run('init');
      assert.notEqual(again.code, 0);
      assert.match(again.stderr, /already exists/);
      const help = await run('help');
      assert.match(help.stdout, /init\s+write a starter profile file/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
