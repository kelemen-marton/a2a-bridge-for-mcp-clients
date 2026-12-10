/** Runtime configuration from environment variables; every value has a working default. */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const APP_DIR_NAME = 'pro-tool-call';
/** The config directory's name before the rename; still used while the new one doesn't exist. */
export const LEGACY_APP_DIR_NAME = 'a2a-bridge-for-mcp-clients';

/** Prefix of every setting's environment variable: `PTC_CALLBACK_PORT`, `PTC_SECRET_…`. */
export const ENV_PREFIX = 'PTC_';
/** The prefix before the rename (`A2A_BRIDGE_CALLBACK_PORT`), still read when the new variable isn't set. */
export const LEGACY_ENV_PREFIX = 'A2A_BRIDGE_';

/**
 * A Claude Desktop extension option the user left empty: depending on the client version, the manifest's
 * `${user_config.<key>}` placeholder can reach the server as it is.
 */
const UNFILLED_OPTION = /^\$\{user_config\.[\w-]+\}$/;

/**
 * A setting from the environment: `PTC_<name>`, else `A2A_BRIDGE_<name>`. An empty variable, or an unfilled
 * extension option, counts as unset. `variable` names the one that was read (or the new name when neither is set),
 * for error messages.
 */
export function setting(env: NodeJS.ProcessEnv, name: string): { value: string | undefined; variable: string } {
  for (const variable of [`${ENV_PREFIX}${name}`, `${LEGACY_ENV_PREFIX}${name}`]) {
    const value = env[variable];
    if (value !== undefined && value !== '' && !UNFILLED_OPTION.test(value)) return { value, variable };
  }
  return { value: undefined, variable: `${ENV_PREFIX}${name}` };
}

export interface Config {
  /** JSON file with agent profiles; missing file means "Rovo only". */
  profilesFile: string;
  /** One credentials file per agent lives here. */
  credentialsDir: string;
  /** Fixed loopback port: redirect URIs registered with authorization servers must stay stable. */
  callbackPort: number;
  /** How long ask_agent waits before returning a still-running task. */
  askTimeoutMs: number;
  requestTimeoutMs: number;
  loginTimeoutMs: number;
  /** How long an agent card (and the endpoint and OAuth settings from it) is used before it is fetched again. */
  cardTtlMs: number;
  /** The conversations this client started, kept across restarts. */
  sessionsFile: string;
  /** Log every JSON-RPC request sent to an agent (method, endpoint, params; never credentials). Off by default. */
  logPayloads: boolean;
  /** Save the start of each conversation's first message as its title. On by default. */
  sessionTitles: boolean;
  /** Sites the user added from the chat or the CLI, merged into the profiles. */
  userSitesFile: string;
}

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  const { value: raw, variable } = setting(env, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0 || value > max) {
    throw new Error(`${variable} must be a positive integer${max < Number.MAX_SAFE_INTEGER ? ` <= ${max}` : ''}, got "${raw}"`);
  }
  return value;
}

function flag(env: NodeJS.ProcessEnv, name: string, fallback = false): boolean {
  const { value: given, variable } = setting(env, name);
  const raw = (given ?? '').trim().toLowerCase();
  if (raw === '') return fallback;
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') return false;
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') return true;
  throw new Error(`${variable} must be 1/true/yes/on or 0/false/no/off, got "${given}"`);
}

/**
 * `<XDG_CONFIG_HOME or ~/.config>/pro-tool-call`. Until that directory exists, the one from before the rename
 * (`a2a-bridge-for-mcp-clients`) is used if it does, so an upgrade keeps the profile file and the saved sign-ins.
 */
export function configDir(env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = existsSync): string {
  const base = env['XDG_CONFIG_HOME'] || join(homedir(), '.config');
  const dir = join(base, APP_DIR_NAME);
  const legacy = join(base, LEGACY_APP_DIR_NAME);
  return !exists(dir) && exists(legacy) ? legacy : dir;
}

/** `integrations.json` in the config folder, or `agents.json` (the name from before) while only that one exists. */
export function defaultProfilesFile(dir: string, exists: (path: string) => boolean = existsSync): string {
  const current = join(dir, 'integrations.json');
  const legacy = join(dir, 'agents.json');
  return !exists(current) && exists(legacy) ? legacy : current;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = existsSync): Config {
  const dir = configDir(env, exists);
  const credentialsDir = setting(env, 'CREDENTIALS_DIR').value || join(dir, 'credentials');
  return {
    profilesFile: setting(env, 'PROFILES').value || defaultProfilesFile(dir, exists),
    credentialsDir,
    callbackPort: positiveInt(env, 'CALLBACK_PORT', 33418, 65535),
    askTimeoutMs: positiveInt(env, 'ASK_TIMEOUT_MS', 180_000),
    requestTimeoutMs: positiveInt(env, 'REQUEST_TIMEOUT_MS', 120_000),
    loginTimeoutMs: positiveInt(env, 'LOGIN_TIMEOUT_MS', 300_000),
    cardTtlMs: positiveInt(env, 'CARD_TTL_MS', 3_600_000),
    // In the private credentials directory; `_` keeps it apart from agent names.
    sessionsFile: setting(env, 'SESSIONS_FILE').value || join(credentialsDir, '_sessions.json'),
    logPayloads: flag(env, 'LOG_PAYLOADS'),
    sessionTitles: flag(env, 'SESSION_TITLES', true),
    // Next to the default profile, never next to a profile file an administrator may share.
    userSitesFile: setting(env, 'USER_SITES').value || join(dir, 'user-sites.json'),
  };
}

/**
 * The settings the profile file can also make. Request logging is on when either `PTC_LOG_PAYLOADS` or the
 * profile's `logPayloads` turns it on: the extension's and the plugin's checkbox always pass a value, so an
 * unticked box must not override the profile file.
 */
export function withProfileSettings(config: Config, profiles: { logPayloads?: boolean }): Config {
  return profiles.logPayloads && !config.logPayloads ? { ...config, logPayloads: true } : config;
}

/**
 * Credentials file for one agent, or for one of its sites. Agent names and
 * site hostnames are validated, so they are safe as file names.
 */
export function credentialsFile(config: Config, agent: string, site?: string): string {
  return join(config.credentialsDir, site ? `${agent}@${site}.json` : `${agent}.json`);
}
