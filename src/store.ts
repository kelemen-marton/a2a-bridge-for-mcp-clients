/** Persists the dynamically registered client and its tokens, readable by the current user only. */
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { log } from './log.ts';
import { errorMessage } from './http.ts';

export interface ClientRegistration {
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
}

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  /** Epoch milliseconds; absent when the server did not say. */
  expiresAt?: number;
  scope?: string;
}

export interface StoredAuth {
  /** Authorization server the client was registered with. */
  issuer: string;
  client: ClientRegistration;
  tokens?: TokenSet;
}

export function defaultStorePath(env: NodeJS.ProcessEnv = process.env): string {
  const base = env['XDG_CONFIG_HOME'] || join(homedir(), '.config');
  return join(base, 'atlassian-rovo-a2a-bridge', 'auth.json');
}

export class AuthStore {
  readonly file: string;

  constructor(file: string = defaultStorePath()) {
    this.file = file;
  }

  async load(): Promise<StoredAuth | undefined> {
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
    try {
      return JSON.parse(text) as StoredAuth;
    } catch (err) {
      log(`Ignoring unreadable ${this.file}: ${errorMessage(err)}`);
      return undefined;
    }
  }

  async save(auth: StoredAuth): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(auth, null, 2)}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, this.file);
  }

  async clear(): Promise<void> {
    await rm(this.file, { force: true });
  }
}
