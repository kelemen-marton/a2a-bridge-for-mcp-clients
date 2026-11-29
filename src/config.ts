/** Runtime configuration from environment variables; every value has a working default. */
import { assertSecureUrl } from './http.ts';
import { defaultStorePath } from './store.ts';

export interface Config {
  cardUrl: string;
  /** Fixed loopback port: the redirect URI registered via DCR must stay stable. */
  callbackPort: number;
  /** How long ask_rovo polls before returning a still-running task. */
  askTimeoutMs: number;
  requestTimeoutMs: number;
  loginTimeoutMs: number;
  scopes?: string[];
  storeFile: string;
}

export const DEFAULT_CARD_URL = 'https://a2a.atlassian.com/.well-known/agent.json';

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0 || value > max) {
    throw new Error(`${name} must be a positive integer${max < Number.MAX_SAFE_INTEGER ? ` <= ${max}` : ''}, got "${raw}"`);
  }
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const scopes = env['ROVO_A2A_SCOPES']?.split(/[\s,]+/).filter(Boolean);
  return {
    cardUrl: assertSecureUrl(env['ROVO_A2A_CARD_URL'] || DEFAULT_CARD_URL, 'ROVO_A2A_CARD_URL').toString(),
    callbackPort: positiveInt(env, 'ROVO_A2A_CALLBACK_PORT', 33418, 65535),
    askTimeoutMs: positiveInt(env, 'ROVO_A2A_ASK_TIMEOUT_MS', 180_000),
    requestTimeoutMs: positiveInt(env, 'ROVO_A2A_REQUEST_TIMEOUT_MS', 120_000),
    loginTimeoutMs: positiveInt(env, 'ROVO_A2A_LOGIN_TIMEOUT_MS', 300_000),
    ...(scopes?.length ? { scopes } : {}),
    storeFile: env['ROVO_A2A_AUTH_FILE'] || defaultStorePath(env),
  };
}
