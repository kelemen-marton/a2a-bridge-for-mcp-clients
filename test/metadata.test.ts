import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { ICON_SVG } from '../src/icon.ts';
import { APP_NAME, DESCRIPTION, DISPLAY_NAME, ICONS, REPOSITORY_URL, VERSION } from '../src/meta.ts';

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

  it('keeps the icon in sync across branding/, the server info and server.json', async () => {
    const svg = await readFile(new URL('../branding/icon.svg', import.meta.url), 'utf8');
    assert.equal(ICON_SVG, svg.trim(), 'src/icon.ts must be a copy of branding/icon.svg');
    const [icon, ...more] = ICONS;
    assert.ok(icon);
    assert.equal(more.length, 0);
    assert.equal(icon.mimeType, 'image/svg+xml');
    assert.equal(Buffer.from(icon.src.replace(/^data:image\/svg\+xml;base64,/, ''), 'base64').toString(), ICON_SVG);

    // The registry takes HTTPS icons only: point at branding/ in the release tag, so the links never change.
    const server = await readJson('server.json');
    const raw = REPOSITORY_URL.replace('https://github.com/', 'https://raw.githubusercontent.com/');
    assert.deepEqual(server.icons, [
      { src: `${raw}/v${VERSION}/branding/icon.png`, mimeType: 'image/png', sizes: ['512x512'] },
      { src: `${raw}/v${VERSION}/branding/icon.svg`, mimeType: 'image/svg+xml', sizes: ['any'] },
    ]);
    const png = await readFile(new URL('../branding/icon.png', import.meta.url));
    assert.equal(png.subarray(1, 4).toString(), 'PNG');
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [512, 512], 'IHDR width and height');
  });

  it('keeps the legacy package in step: same version, runs pro-tool-call, and only the old commands', async () => {
    const main = await readJson('package.json');
    const legacy = await readJson('legacy/package.json');
    assert.equal(main.name, 'pro-tool-call');
    assert.equal(legacy.name, 'a2a-bridge-for-mcp-clients');
    assert.equal(legacy.version, main.version);
    assert.deepEqual(legacy.dependencies, { 'pro-tool-call': `^${main.version}` });
    assert.deepEqual(Object.keys(main.bin).sort(), ['pro-tool-call', 'ptc']);
    // No command in both packages, so installing both globally doesn't clash.
    assert.deepEqual(Object.keys(legacy.bin).sort(), ['a2a-bridge', 'a2a-bridge-for-mcp-clients']);
    const bin = await readFile(new URL('../legacy/bin/a2a-bridge.js', import.meta.url), 'utf8');
    assert.match(bin, /import\('pro-tool-call\/dist\/index\.js'\)/);
    assert.doesNotMatch(bin, /console\.log|process\.stdout/, 'stdout is the MCP channel');
  });

  it('documents only environment variables the bridge reads', async () => {
    const server = await readJson('server.json');
    // config.ts reads the settings and activation.ts ENABLED and ENV, each as setting(env, '<name>'): PTC_<name>,
    // else A2A_BRIDGE_<name>. The registry entry documents the new names only.
    const sources = await Promise.all(['config', 'activation'].map((f) => readFile(new URL(`../src/${f}.ts`, import.meta.url), 'utf8')));
    for (const { name } of server.packages[0].environmentVariables) {
      assert.match(name, /^PTC_/);
      const setting = name.slice('PTC_'.length);
      assert.ok(sources.some((s) => s.includes(`'${setting}'`)), `${name} is not read by src/config.ts or src/activation.ts`);
    }
  });
});
