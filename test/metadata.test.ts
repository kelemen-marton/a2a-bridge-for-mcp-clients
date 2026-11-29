import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { APP_NAME, DESCRIPTION, DISPLAY_NAME, REPOSITORY_URL, VERSION } from '../src/meta.ts';

const readJson = async (file: string) => JSON.parse(await readFile(new URL(`../${file}`, import.meta.url), 'utf8'));

describe('release metadata', () => {
  it('keeps package.json, server.json and the server metadata in sync', async () => {
    const pkg = await readJson('package.json');
    const server = await readJson('server.json');
    const [npm] = server.packages;

    assert.equal(pkg.name, APP_NAME);
    assert.equal(pkg.version, VERSION);
    assert.equal(server.version, VERSION);
    assert.equal(npm.version, VERSION);
    assert.equal(npm.identifier, pkg.name);
    assert.equal(npm.registryType, 'npm');
    assert.equal(npm.transport.type, 'stdio');

    // The registry verifies npm ownership through mcpName.
    assert.equal(pkg.mcpName, server.name);
    assert.match(server.name, /^io\.github\.kelemen-marton\//);

    assert.equal(server.title, DISPLAY_NAME);
    assert.equal(server.description, DESCRIPTION);
    assert.ok(server.description.length <= 100, 'registry limit');
    assert.equal(server.repository.url, REPOSITORY_URL);
  });

  it('documents only environment variables the bridge reads', async () => {
    const server = await readJson('server.json');
    const config = await readFile(new URL('../src/config.ts', import.meta.url), 'utf8');
    for (const { name } of server.packages[0].environmentVariables) {
      assert.ok(config.includes(`'${name}'`), `${name} is not read by src/config.ts`);
    }
  });
});
