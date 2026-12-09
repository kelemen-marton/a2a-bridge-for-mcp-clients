/**
 * `ptc claude-connectors hide|show|status`. Claude Code loads the connectors of the user's claude.ai account next
 * to Pro-Tool-Call unless `ENABLE_CLAUDEAI_MCP_SERVERS` is false in its settings. `hide` sets that variable and
 * enables the Pro-Tool-Call plugin; `show` removes the variable and disables the plugin. Only those entries of the
 * user's Claude Code settings file change, and the file is replaced in one step.
 */
import { randomBytes } from 'node:crypto';
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { APP_NAME, DISPLAY_NAME } from './meta.ts';

export const CONNECTORS_VARIABLE = 'ENABLE_CLAUDEAI_MCP_SERVERS';
/** The plugin as this repository's marketplace (`.claude-plugin/marketplace.json`) installs it. */
export const PLUGIN_ID = `${APP_NAME}@${APP_NAME}`;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** What Claude Code reads as "off" for the variable. */
export const isOff = (value: unknown): boolean =>
  value === false || (typeof value === 'string' && ['false', '0', 'no', 'off'].includes(value.trim().toLowerCase()));

/** Claude Code's config folder: `CLAUDE_CONFIG_DIR`, else `~/.claude`. */
export const claudeConfigDir = (env: NodeJS.ProcessEnv = process.env): string => env['CLAUDE_CONFIG_DIR'] || join(homedir(), '.claude');

async function readJson(file: string, missing: Json | undefined): Promise<Json> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' && missing) return missing;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON; fix it, then run this again`);
  }
  if (!isObject(parsed)) throw new Error(`${file} does not hold a JSON object; fix it, then run this again`);
  return parsed;
}

/** The section of the settings file at `key`, which must be an object if present. */
function section(settings: Json, key: string, file: string): Json | undefined {
  const value = settings[key];
  if (value !== undefined && !isObject(value)) throw new Error(`"${key}" in ${file} is not an object; fix it, then run this again`);
  return value;
}

/**
 * The installed Pro-Tool-Call plugin, from Claude Code's plugin registry: only the one from this repository's
 * marketplace (also named pro-tool-call), never a same-named plugin from another marketplace.
 */
async function installedPlugins(dir: string): Promise<string[]> {
  const registry = await readJson(join(dir, 'plugins', 'installed_plugins.json'), {}).catch(() => ({}) as Json);
  const plugins = isObject(registry['plugins']) ? registry['plugins'] : {};
  return Object.keys(plugins).filter((id) => id === PLUGIN_ID);
}

export interface ConnectorsState {
  settingsFile: string;
  hidden: boolean;
  plugins: Array<{ id: string; enabled: boolean }>;
}

export async function connectorsState(env: NodeJS.ProcessEnv = process.env): Promise<ConnectorsState> {
  const dir = claudeConfigDir(env);
  const settingsFile = join(dir, 'settings.json');
  const settings = await readJson(settingsFile, {});
  const enabled = section(settings, 'enabledPlugins', settingsFile) ?? {};
  return {
    settingsFile,
    hidden: isOff(section(settings, 'env', settingsFile)?.[CONNECTORS_VARIABLE]),
    plugins: (await installedPlugins(dir)).map((id) => ({ id, enabled: enabled[id] === true })),
  };
}

/** Writes through a temporary file next to it, keeping the file's mode. */
async function writeJson(file: string, value: Json): Promise<void> {
  const mode = await stat(file).then(
    (s) => s.mode & 0o777,
    () => 0o600,
  );
  const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    // A new file of its own: never one that is already there.
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode, flag: 'wx' });
    await rename(temporary, file);
  } catch (err) {
    await rm(temporary, { force: true });
    throw err;
  }
}

/** Hides (`hide`) or shows the claude.ai connectors, enabling or disabling the Pro-Tool-Call plugin with them. */
export async function setConnectors(hide: boolean, env: NodeJS.ProcessEnv = process.env): Promise<{ state: ConnectorsState; changed: boolean }> {
  const dir = claudeConfigDir(env);
  const settingsFile = join(dir, 'settings.json');
  const exists = await stat(dir).then(
    (s) => s.isDirectory(),
    () => false,
  );
  if (!exists) throw new Error(`No Claude Code config folder at ${dir}; is Claude Code installed? (CLAUDE_CONFIG_DIR picks another one.)`);
  const settings = await readJson(settingsFile, {});
  const vars = { ...section(settings, 'env', settingsFile) };
  const enabled = { ...section(settings, 'enabledPlugins', settingsFile) };
  const before = JSON.stringify(settings);

  if (hide) vars[CONNECTORS_VARIABLE] = 'false';
  else delete vars[CONNECTORS_VARIABLE];
  for (const id of await installedPlugins(dir)) enabled[id] = hide;

  const next: Json = { ...settings };
  if (Object.keys(vars).length) next['env'] = vars;
  else delete next['env'];
  if (Object.keys(enabled).length) next['enabledPlugins'] = enabled;
  const changed = JSON.stringify(next) !== before;
  if (changed) await writeJson(settingsFile, next);
  return { state: await connectorsState(env), changed };
}

export function describeConnectors(state: ConnectorsState): string {
  const lines = [
    `claude.ai connectors in new Claude Code sessions: ${state.hidden ? `hidden (${CONNECTORS_VARIABLE}=false)` : 'shown'}`,
    state.plugins.length
      ? state.plugins.map((p) => `${DISPLAY_NAME} plugin ${p.id}: ${p.enabled ? 'enabled' : 'disabled'}`).join('\n')
      : `${DISPLAY_NAME} plugin: not installed`,
    `Settings: ${state.settingsFile}`,
  ];
  return lines.join('\n');
}

export async function claudeConnectorsCommand(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const [action = 'status', ...extra] = args;
  if (extra.length || !['hide', 'show', 'status'].includes(action)) throw new Error('Usage: claude-connectors hide | show | status');
  if (action === 'status') return describeConnectors(await connectorsState(env));
  const { state, changed } = await setConnectors(action === 'hide', env);
  return [
    describeConnectors(state),
    changed
      ? 'Claude Code sessions started from now on use this; sessions already open keep what they loaded.'
      : 'Nothing to change.',
    ...(action === 'hide' && !state.plugins.length ? [`Without the plugin, register ${APP_NAME} with Claude Code yourself (see the README).`] : []),
  ].join('\n');
}
