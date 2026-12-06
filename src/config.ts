/** Runtime configuration from environment variables; every value has a working default. */
import { homedir } from 'node:os';
import { join } from 'node:path';

export const APP_DIR_NAME = 'a2a-bridge-for-mcp-clients';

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
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0 || value > max) {
    throw new Error(`${name} must be a positive integer${max < Number.MAX_SAFE_INTEGER ? ` <= ${max}` : ''}, got "${raw}"`);
  }
  return value;
}

function flag(env: NodeJS.ProcessEnv, name: string, fallback = false): boolean {
  const raw = (env[name] ?? '').trim().toLowerCase();
  if (raw === '') return fallback;
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') return false;
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') return true;
  throw new Error(`${name} must be 1/true/yes/on or 0/false/no/off, got "${env[name]}"`);
}

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env['XDG_CONFIG_HOME'] || join(homedir(), '.config'), APP_DIR_NAME);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dir = configDir(env);
  const credentialsDir = env['A2A_BRIDGE_CREDENTIALS_DIR'] || join(dir, 'credentials');
  return {
    profilesFile: env['A2A_BRIDGE_PROFILES'] || join(dir, 'agents.json'),
    credentialsDir,
    callbackPort: positiveInt(env, 'A2A_BRIDGE_CALLBACK_PORT', 33418, 65535),
    askTimeoutMs: positiveInt(env, 'A2A_BRIDGE_ASK_TIMEOUT_MS', 180_000),
    requestTimeoutMs: positiveInt(env, 'A2A_BRIDGE_REQUEST_TIMEOUT_MS', 120_000),
    loginTimeoutMs: positiveInt(env, 'A2A_BRIDGE_LOGIN_TIMEOUT_MS', 300_000),
    cardTtlMs: positiveInt(env, 'A2A_BRIDGE_CARD_TTL_MS', 3_600_000),
    // In the private credentials directory; `_` keeps it apart from agent names.
    sessionsFile: env['A2A_BRIDGE_SESSIONS_FILE'] || join(credentialsDir, '_sessions.json'),
    logPayloads: flag(env, 'A2A_BRIDGE_LOG_PAYLOADS'),
    sessionTitles: flag(env, 'A2A_BRIDGE_SESSION_TITLES', true),
    // Next to the default profile, never next to a profile file an administrator may share.
    userSitesFile: env['A2A_BRIDGE_USER_SITES'] || join(dir, 'user-sites.json'),
  };
}

/**
 * Credentials file for one agent, or for one of its sites. Agent names and
 * site hostnames are validated, so they are safe as file names.
 */
export function credentialsFile(config: Config, agent: string, site?: string): string {
  return join(config.credentialsDir, site ? `${agent}@${site}.json` : `${agent}.json`);
}
