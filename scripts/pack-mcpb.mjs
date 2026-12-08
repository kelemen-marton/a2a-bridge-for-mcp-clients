// Packs the Claude Desktop extension (MCPB): mcpb/manifest.json, the icon, the built server and its production
// dependencies, zipped as build/pro-tool-call-<version>.mcpb. Run `npm run build` first (`npm run pack:mcpb` does).
// Needs the `zip` command (macOS, Linux; on Windows, Git Bash or WSL).
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const manifest = JSON.parse(readFileSync(join(root, 'mcpb', 'manifest.json'), 'utf8'));
if (manifest.version !== pkg.version) throw new Error(`mcpb/manifest.json is ${manifest.version}, package.json is ${pkg.version}`);
if (!existsSync(join(root, 'dist', 'index.js'))) throw new Error('dist/index.js is missing: run npm run build first');

const stage = mkdtempSync(join(tmpdir(), 'ptc-mcpb-'));
try {
  copyFileSync(join(root, 'mcpb', 'manifest.json'), join(stage, 'manifest.json'));
  copyFileSync(join(root, 'branding', 'icon.png'), join(stage, 'icon.png'));
  for (const file of ['README.md', 'LICENSE', 'package-lock.json']) copyFileSync(join(root, file), join(stage, file));
  mkdirSync(join(stage, 'dist'));
  for (const file of readdirSync(join(root, 'dist')).filter((f) => f.endsWith('.js'))) {
    copyFileSync(join(root, 'dist', file), join(stage, 'dist', file));
  }
  // Production dependencies only, exactly as locked, without running their install scripts. npm ci needs the
  // package.json the lock file was made from.
  copyFileSync(join(root, 'package.json'), join(stage, 'package.json'));
  execFileSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: stage,
    stdio: ['ignore', 'ignore', 'inherit'],
    shell: process.platform === 'win32',
  });
  rmSync(join(stage, 'package-lock.json'));
  // The shipped package.json: the server reads its version from it, and "type": "module" loads dist/ as ESM.
  const { scripts: _scripts, devDependencies: _dev, ...shipped } = pkg;
  writeFileSync(join(stage, 'package.json'), `${JSON.stringify(shipped, null, 2)}\n`);

  const outDir = join(root, 'build');
  const out = join(outDir, `${pkg.name}-${pkg.version}.mcpb`);
  mkdirSync(outDir, { recursive: true });
  rmSync(out, { force: true });
  // -X: no extra file attributes; -q: quiet. Zipping from inside the stage keeps the paths relative.
  execFileSync('zip', ['-r', '-X', '-q', out, '.'], { cwd: stage, stdio: 'inherit' });
  console.error(`wrote ${out}`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
