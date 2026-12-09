import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { setting } from '../src/config.ts';
import { TOOLS } from '../src/help.ts';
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

describe('Claude Desktop extension (mcpb/manifest.json)', () => {
  it('matches the package and the server metadata', async () => {
    const manifest = await readJson('mcpb/manifest.json');
    const pkg = await readJson('package.json');
    assert.equal(manifest.manifest_version, '0.3');
    assert.equal(manifest.name, APP_NAME);
    assert.equal(manifest.display_name, DISPLAY_NAME);
    assert.equal(manifest.version, VERSION);
    assert.equal(manifest.description, DESCRIPTION);
    assert.equal(manifest.license, pkg.license);
    assert.equal(manifest.author.name, pkg.author);
    assert.equal(manifest.repository.url, REPOSITORY_URL);
    assert.equal(manifest.homepage, REPOSITORY_URL);
    assert.equal(manifest.compatibility.runtimes.node, pkg.engines.node);
    assert.ok(manifest.keywords.every((k: string) => pkg.keywords.includes(k)));
  });

  it('runs the bundled dist/index.js with the icon from branding/ and lists the fixed tools', async () => {
    const manifest = await readJson('mcpb/manifest.json');
    // scripts/pack-mcpb.mjs copies branding/icon.png (checked above) to the bundle's icon.png.
    assert.equal(manifest.icon, 'icon.png');
    assert.equal(manifest.server.type, 'node');
    assert.equal(manifest.server.entry_point, 'dist/index.js');
    assert.equal(manifest.server.mcp_config.command, 'node');
    assert.deepEqual(manifest.server.mcp_config.args, ['${__dirname}/dist/index.js']);
    assert.deepEqual(manifest.tools, TOOLS.map(({ name, summary }) => ({ name, description: summary })));
    // Plain mode forwards a server's own tools, and each agent may add a connect tool.
    assert.equal(manifest.tools_generated, true);
  });

  it('passes each option to a PTC_ variable the bridge reads, and an empty option counts as unset', async () => {
    const manifest = await readJson('mcpb/manifest.json');
    const server = await readJson('server.json');
    const documented = new Set(server.packages[0].environmentVariables.map((v: { name: string }) => v.name));
    const env: Record<string, string> = manifest.server.mcp_config.env;
    const option = (placeholder: string) => /^\$\{user_config\.([\w-]+)\}$/.exec(placeholder)?.[1];
    assert.deepEqual(Object.values(env).map(option).sort(), Object.keys(manifest.user_config).sort(), 'each option once, nothing else');
    for (const [variable, placeholder] of Object.entries(env)) {
      assert.ok(documented.has(variable), `${variable} is not a documented setting`);
      assert.equal(manifest.user_config[option(placeholder)!].required, false);
      // A client that passes an unfilled option's placeholder unchanged leaves the setting at its default.
      assert.equal(setting({ [variable]: placeholder }, variable.slice('PTC_'.length)).value, undefined);
    }
    assert.equal(manifest.user_config.profiles.type, 'file');
    assert.equal(manifest.user_config.log_payloads.type, 'boolean');
  });
});

describe('plugin marketplace (.claude-plugin/marketplace.json, plugin/)', () => {
  it('lists the one plugin from ./plugin under the same name', async () => {
    const marketplace = await readJson('.claude-plugin/marketplace.json');
    const plugin = await readJson('plugin/.claude-plugin/plugin.json');
    assert.equal(marketplace.name, APP_NAME);
    assert.equal(marketplace.owner.name, (await readJson('package.json')).author);
    assert.deepEqual(
      marketplace.plugins.map((p: { name: string; source: string }) => [p.name, p.source]),
      [[APP_NAME, './plugin']],
    );
    // The version lives only in plugin.json: one in the entry too would be ignored, and could disagree.
    assert.equal(marketplace.plugins[0].version, undefined);
    assert.equal(marketplace.plugins[0].description, plugin.description);
  });

  it('matches the package, and runs exactly this version from npm, so an update comes with each release', async () => {
    const plugin = await readJson('plugin/.claude-plugin/plugin.json');
    const pkg = await readJson('package.json');
    assert.equal(plugin.name, APP_NAME);
    assert.equal(plugin.displayName, DISPLAY_NAME);
    assert.equal(plugin.version, VERSION);
    assert.equal(plugin.license, pkg.license);
    assert.equal(plugin.author.name, pkg.author);
    assert.equal(plugin.repository, REPOSITORY_URL);
    assert.equal(plugin.homepage, REPOSITORY_URL);
    assert.ok(plugin.keywords.every((k: string) => pkg.keywords.includes(k)));
    assert.deepEqual(Object.keys(plugin.mcpServers), [APP_NAME]);
    const server = plugin.mcpServers[APP_NAME];
    assert.equal(server.command, 'npx');
    assert.deepEqual(server.args, ['-y', `${pkg.name}@${VERSION}`]);
  });

  it('offers the same settings as the Claude Desktop extension', async () => {
    const plugin = await readJson('plugin/.claude-plugin/plugin.json');
    const manifest = await readJson('mcpb/manifest.json');
    assert.deepEqual(plugin.mcpServers[APP_NAME].env, manifest.server.mcp_config.env);
    assert.deepEqual(plugin.userConfig, manifest.user_config);
  });

  it('declares a copy of branding/icon.png as its icon', async () => {
    const plugin = await readJson('plugin/.claude-plugin/plugin.json');
    assert.equal(plugin.icon, './icon.png');
    const read = (file: string) => readFile(new URL(`../${file}`, import.meta.url));
    assert.ok((await read('plugin/icon.png')).equals(await read('branding/icon.png')));
  });
});
