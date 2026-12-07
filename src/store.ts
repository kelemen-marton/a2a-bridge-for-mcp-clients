/** Persists the dynamically registered client and its tokens, readable by the current user only. */
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { log } from './log.ts';
import { errorMessage } from './http.ts';
import type { SiteIdentity } from './sites.ts';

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
  /** Token endpoint the refresh token may be sent to. */
  tokenEndpoint?: string;
  /** A2A endpoint the access token may be sent to. */
  endpoint?: string;
  client: ClientRegistration;
  tokens?: TokenSet;
  /** The site these tokens are for (Atlassian), checked against the token on use. */
  site?: SiteIdentity;
}

/**
 * Runs `fn` holding the locks of several stores. Locks are always taken in
 * file-name order, so two callers locking the same pair cannot deadlock.
 */
export async function withLocks<T>(stores: readonly AuthStore[], fn: () => Promise<T>): Promise<T> {
  const ordered = [...new Map(stores.map((store) => [store.file, store])).entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, store]) => store);
  const run = (i: number): Promise<T> => (i === ordered.length ? fn() : ordered[i]!.withLock(() => run(i + 1)));
  return run(0);
}

const PRIVATE_FILE = 0o600;
/** A `.break` file older than this was left by a crashed process. */
const BREAKER_STALE_MS = 10_000;
const PRIVATE_DIR = 0o700;
const isPosix = process.platform !== 'win32';

/** Errors Windows gives while another handle has the target open (a reader, a virus scanner): they pass. */
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * Renames `from` to `to`, retrying for up to about two seconds while the target is busy. On Windows a
 * rename over a file another process is reading fails for a moment; elsewhere these errors are final.
 */
export async function renameWhenFree(
  from: string,
  to: string,
  { move = rename, retries = isPosix ? 0 : 20, delayMs = 100 }: { move?: (a: string, b: string) => Promise<void>; retries?: number; delayMs?: number } = {},
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await move(from, to);
    } catch (err) {
      if (attempt >= retries || !BUSY.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/** A JSON file readable by the current user only: atomic writes, a cross-process lock. */
export interface PrivateJsonFileOptions {
  /** Make an existing parent directory private too (true for the credentials directory). */
  tightenDir?: boolean;
  /** Files larger than this are ignored on load. */
  maxBytes?: number;
}

export class PrivateJsonFile<T> {
  readonly file: string;
  readonly #tightenDir: boolean;
  readonly #maxBytes: number;

  constructor(file: string, { tightenDir = true, maxBytes = 4 * 1024 * 1024 }: PrivateJsonFileOptions = {}) {
    this.file = file;
    this.#tightenDir = tightenDir;
    this.#maxBytes = maxBytes;
  }

  async load(): Promise<T | undefined> {
    let text: string;
    try {
      const { size } = await stat(this.file);
      if (size > this.#maxBytes) {
        log(`Ignoring ${this.file}: ${size} bytes is more than ${this.#maxBytes}`);
        return undefined;
      }
      text = await readFile(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
    await this.#tightenMode();
    try {
      return JSON.parse(text) as T;
    } catch (err) {
      log(`Ignoring unreadable ${this.file}: ${errorMessage(err)}`);
      return undefined;
    }
  }

  /** Atomic write: a fresh private temp file renamed over the old one. */
  async save(value: T): Promise<void> {
    const dir = dirname(this.file);
    await mkdir(dir, { recursive: true, mode: PRIVATE_DIR });
    // mkdir's mode only applies to directories it creates; fix a pre-existing one too
    // (the credentials directory), but never a folder someone pointed a file into.
    if (isPosix && this.#tightenDir) await chmod(dir, PRIVATE_DIR);
    const tmp = `${this.file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: PRIVATE_FILE, flag: 'wx' });
      await renameWhenFree(tmp, this.file);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }

  async clear(): Promise<void> {
    await rm(this.file, { force: true });
  }

  /**
   * Runs `fn` while holding an exclusive lock file next to the store, so
   * several bridge processes never refresh with the same refresh token.
   * The lock holds a random owner token: only its owner removes it. A lock
   * older than `staleMs` (a crashed holder) is broken by one waiter at a time,
   * so two waiters cannot both break it and then delete each other's new lock.
   */
  async withLock<T>(fn: () => Promise<T>, { timeoutMs = 30_000, staleMs = 60_000 } = {}): Promise<T> {
    const lock = `${this.file}.lock`;
    const owner = randomBytes(12).toString('hex');
    await mkdir(dirname(this.file), { recursive: true, mode: PRIVATE_DIR });
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        const handle = await open(lock, 'wx', PRIVATE_FILE);
        try {
          await handle.writeFile(owner);
        } finally {
          await handle.close();
        }
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
        if (age > staleMs && (await this.#breakStaleLock(lock, staleMs))) continue;
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${lock}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    try {
      return await fn();
    } finally {
      const current = await readFile(lock, 'utf8').catch(() => undefined);
      if (current === owner) await rm(lock, { force: true });
    }
  }

  /**
   * Removes a stale lock. Only one process breaks at a time (it holds a
   * `.break` file) and it re-checks the lock's age just before removing it, so
   * a fresh lock taken by another waiter is never removed. Returns false when
   * another process is breaking it.
   */
  async #breakStaleLock(lock: string, staleMs: number): Promise<boolean> {
    const breaker = `${lock}.break`;
    try {
      await (await open(breaker, 'wx', PRIVATE_FILE)).close();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      // A breaker that crashed leaves its file behind; it only takes milliseconds otherwise.
      const age = await stat(breaker).then((s) => Date.now() - s.mtimeMs, () => 0);
      if (age > BREAKER_STALE_MS) await rm(breaker, { force: true });
      return false;
    }
    try {
      const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => -1);
      if (age > staleMs) await rm(lock, { force: true });
      return true;
    } finally {
      await rm(breaker, { force: true });
    }
  }

  /** Refuses files owned by someone else; makes group/other-readable files private again. */
  async #tightenMode(): Promise<void> {
    if (!isPosix) return;
    const { mode, uid } = await stat(this.file);
    if (typeof process.getuid === 'function' && uid !== process.getuid()) {
      throw new Error(`${this.file} is owned by another user; refusing to use it`);
    }
    if ((mode & 0o077) !== 0) {
      log(`${this.file} was readable by other users; restricting it to mode 600`);
      await chmod(this.file, PRIVATE_FILE);
    }
  }
}

/** Persists the dynamically registered client and its tokens. */
export class AuthStore extends PrivateJsonFile<StoredAuth> {}
