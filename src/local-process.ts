/**
 * The MCP transport to a local server (docs/design/local-stdio-servers.md, "Process lifecycle"): the program
 * runs as a child process and speaks newline-delimited JSON-RPC on its stdin and stdout. Unlike the SDK's
 * stdio transport, this one
 *
 * - starts the child in its own process group (POSIX), so stopping it also stops what it started
 *   (`npx` runs the server as its own child): SIGTERM to the group, then SIGKILL after 2 seconds;
 *   on Windows, `taskkill /T /F`;
 * - gives the child only the environment `childEnvironment` builds;
 * - bounds stdout: a message over `maxMessageBytes` ends the session as a protocol error;
 * - passes stderr to the bridge's log, each line prefixed with the agent, at most 4 KiB per line and
 *   20 lines per second, and never to the client.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync } from 'node:fs';
import { extname, isAbsolute, win32 } from 'node:path';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { deserializeMessage, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { childEnvironment, describeRun, fillRun, type LocalRun } from './local.ts';
import { log } from './log.ts';
import { DISPLAY_NAME } from './meta.ts';

/** A stderr line kept at most, in bytes; the rest of the line is dropped. */
export const MAX_STDERR_LINE_BYTES = 4 * 1024;
/** stderr lines logged per second at most; the others are counted and the count logged. */
export const MAX_STDERR_LINES_PER_SECOND = 20;
/** How long a stopped server's process group gets between SIGTERM and SIGKILL. */
export const STOP_GRACE_MS = 2_000;

export type Spawner = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface LocalTransportOptions {
  /** Name in log lines (the agent). */
  label: string;
  /** The largest JSON-RPC message read from stdout, in bytes. */
  maxMessageBytes: number;
  /** Where the environment's variables and secrets are read from (default: the bridge's own environment). */
  env?: NodeJS.ProcessEnv;
  spawn?: Spawner;
  platform?: NodeJS.Platform;
  /** Signals a process group (`process.kill(-pid, signal)` by default). */
  killGroup?: (pid: number, signal: NodeJS.Signals) => void;
  now?: () => number;
  /** Where stderr lines and process notes go (default: the bridge's log). */
  logLine?: (line: string) => void;
  /** Whether a file exists, for finding a command through PATH on Windows. */
  exists?: (path: string) => boolean;
  /** The client's workspace folder, for `${workspaceFolder}` (asked each time the server starts). */
  workspaceFolder?: () => Promise<string | undefined>;
}

/** Local servers still running, by process id: how to signal each one's process group. */
const running = new Map<number, (signal: NodeJS.Signals) => void>();
let hooked = false;
function track(pid: number, signal: (signal: NodeJS.Signals) => void): void {
  running.set(pid, signal);
  if (hooked) return;
  hooked = true;
  // Only synchronous work is possible here: the groups get SIGTERM, with no time left for SIGKILL.
  process.once('exit', () => {
    for (const send of running.values()) send('SIGTERM');
  });
  // Node runs no 'exit' handlers when a signal ends it, and the servers' process groups don't get the signal:
  // stop them first, then exit as the signal would have.
  for (const [name, code] of [
    ['SIGTERM', 143],
    ['SIGINT', 130],
    ['SIGHUP', 129],
  ] as const) {
    process.once(name, () => void stopLocalServers().finally(() => process.exit(code)));
  }
}

/** Whether a process still runs. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stops every local server still running and what each started: SIGTERM to their process groups, then SIGKILL
 * to the groups after `graceMs` at most. For shutting down: the bridge exits when this resolves.
 */
export async function stopLocalServers(graceMs: number = STOP_GRACE_MS): Promise<void> {
  const groups = [...running];
  for (const [, send] of groups) send('SIGTERM');
  const deadline = Date.now() + graceMs;
  while (groups.some(([pid]) => alive(pid)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  // What a server started may still run after the server itself has gone.
  for (const [, send] of groups) send('SIGKILL');
}

/** Splits a stream into lines, each cut at `maxBytes`; what comes after a cut, up to the line's end, is dropped. */
export class LineSplitter {
  #parts: Buffer[] = [];
  #size = 0;
  #cut = false;
  readonly maxBytes: number;
  readonly onLine: (line: string, cut: boolean) => void;
  constructor(maxBytes: number, onLine: (line: string, cut: boolean) => void) {
    this.maxBytes = maxBytes;
    this.onLine = onLine;
  }

  push(chunk: Buffer): void {
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(0x0a, start);
      const end = nl === -1 ? chunk.length : nl;
      if (!this.#cut) {
        const take = Math.min(end - start, this.maxBytes - this.#size);
        if (take > 0) {
          this.#parts.push(chunk.subarray(start, start + take));
          this.#size += take;
        }
        if (end - start > take) this.#cut = true;
      }
      if (nl === -1) return;
      this.#emit();
      start = nl + 1;
    }
  }

  /** The last line, if the stream ended without a newline. */
  end(): void {
    if (this.#size || this.#cut) this.#emit();
  }

  #emit(): void {
    const line = Buffer.concat(this.#parts).toString('utf8').replace(/\r$/, '');
    const cut = this.#cut;
    this.#parts = [];
    this.#size = 0;
    this.#cut = false;
    this.onLine(line, cut);
  }
}

/** Passes on at most `perSecond` lines each second, and says how many were dropped. */
export function rateLimited(perSecond: number, out: (line: string) => void, now: () => number = Date.now): (line: string) => void {
  let second = -1;
  let count = 0;
  let dropped = 0;
  return (line) => {
    const current = Math.floor(now() / 1000);
    if (current !== second) {
      if (dropped) out(`(${dropped} more stderr line${dropped === 1 ? '' : 's'} dropped)`);
      second = current;
      count = 0;
      dropped = 0;
    }
    if (count < perSecond) {
      count++;
      out(line);
    } else dropped++;
  };
}

/** Reads newline-delimited JSON-RPC messages, failing on a message larger than `maxBytes`. */
export class MessageReader {
  #parts: Buffer[] = [];
  #size = 0;
  readonly maxBytes: number;
  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  /** The complete messages in `chunk` (with what came before it). Throws on an oversized or malformed message. */
  push(chunk: Buffer): JSONRPCMessage[] {
    const messages: JSONRPCMessage[] = [];
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(0x0a, start);
      if (nl === -1) {
        const rest = chunk.subarray(start);
        if (this.#size + rest.length > this.maxBytes) throw new Error(`a message from the server is over ${this.maxBytes} bytes`);
        if (rest.length) {
          this.#parts.push(rest);
          this.#size += rest.length;
        }
        return messages;
      }
      const piece = chunk.subarray(start, nl);
      if (this.#size + piece.length > this.maxBytes) throw new Error(`a message from the server is over ${this.maxBytes} bytes`);
      const line = (this.#parts.length ? Buffer.concat([...this.#parts, piece]) : piece).toString('utf8').replace(/\r$/, '');
      this.#parts = [];
      this.#size = 0;
      start = nl + 1;
      if (!line.trim()) continue;
      messages.push(deserializeMessage(line));
    }
  }
}

/** The MCP SDK transport to one local server process. */
export class LocalProcessTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  readonly #run: LocalRun;
  readonly #opts: LocalTransportOptions;
  readonly #platform: NodeJS.Platform;
  readonly #log: (line: string) => void;
  #child: ChildProcess | undefined;
  #exited: Promise<void> | undefined;
  #closed = false;
  #failure: string | undefined;

  constructor(run: LocalRun, opts: LocalTransportOptions) {
    this.#run = run;
    this.#opts = opts;
    this.#platform = opts.platform ?? process.platform;
    this.#log = opts.logLine ?? log;
  }

  /** Why the server stopped on its own (it exited, or broke the protocol); unset when it was closed or still runs. */
  get failure(): string | undefined {
    return this.#failure;
  }

  /** The child's process id once started. */
  get pid(): number | undefined {
    return this.#child?.pid;
  }

  async start(): Promise<void> {
    if (this.#child) throw new Error(`${this.#opts.label}: already started`);
    const source = this.#opts.env ?? process.env;
    const filled = fillRun(this.#run, source, await this.#opts.workspaceFolder?.().catch(() => undefined));
    for (const note of filled.notes) this.#log(`${this.#opts.label}: ${note}`);
    const run = filled.run;
    const env = childEnvironment(run, source);
    const spawnFn = this.#opts.spawn ?? spawn;
    const target =
      this.#platform === 'win32' ? windowsCommand(run.command, run.args, env, run.cwd, this.#opts.exists ?? existsSync) : { file: run.command, args: run.args };
    const child = spawnFn(target.file, target.args, {
      env,
      ...(run.cwd ? { cwd: run.cwd } : {}),
      ...(target.verbatim ? { windowsVerbatimArguments: true } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      // Its own process group, so stopping it reaches what it started.
      detached: this.#platform !== 'win32',
    });
    this.#child = child;
    // As written: filled placeholders may hold values of the bridge's environment that don't belong in a log.
    this.#log(`${this.#opts.label}: starting ${describeRun(this.#run)}`);

    const reader = new MessageReader(this.#opts.maxMessageBytes);
    let broken = false;
    child.stdout!.on('data', (chunk: Buffer) => {
      // After a protocol error, nothing more the server writes is read: it is being stopped.
      if (broken) return;
      let messages: JSONRPCMessage[];
      try {
        messages = reader.push(chunk);
      } catch (err) {
        broken = true;
        this.#failure = `it broke the protocol: ${(err as Error).message}`;
        this.onerror?.(new Error(`${this.#opts.label}: ${(err as Error).message}; stopping it`));
        void this.close();
        return;
      }
      for (const message of messages) this.onmessage?.(message);
    });

    const limited = rateLimited(MAX_STDERR_LINES_PER_SECOND, (line) => this.#log(`${this.#opts.label} (stderr): ${line}`), this.#opts.now);
    const stderr = new LineSplitter(MAX_STDERR_LINE_BYTES, (line, cut) => limited(cut ? `${line} …(cut)` : line));
    child.stderr!.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.stderr!.on('end', () => stderr.end());
    // Writing to a server that has exited fails here as well as in send().
    child.stdin!.on('error', () => undefined);

    this.#exited = new Promise((resolve) => {
      child.once('exit', (code, signal) => {
        if (child.pid !== undefined) running.delete(child.pid);
        if (!this.#closed) {
          this.#failure = `it exited (${signal ? `signal ${signal}` : `code ${code}`})`;
          this.#log(`${this.#opts.label}: the server ${this.#failure.slice(3)}`);
        }
        this.#closed = true;
        resolve();
        this.onclose?.();
      });
      // A program that never started emits no 'exit': it is over all the same.
      child.once('error', () => {
        if (child.pid === undefined) resolve();
      });
    });

    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => {
        if (child.pid !== undefined) track(child.pid, (signal) => this.#signal(child.pid!, signal));
        resolve();
      });
      child.once('error', (err: NodeJS.ErrnoException) => {
        this.#closed = true;
        reject(new Error(startError(run.command, err)));
      });
    });
    child.on('error', (err) => this.onerror?.(new Error(`${this.#opts.label}: ${err.message}`)));
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const stdin = this.#child?.stdin;
    if (!stdin || this.#closed) throw new Error(`${this.#opts.label}: the server is not running`);
    const data = serializeMessage(message);
    await new Promise<void>((resolve, reject) => {
      // The callback runs once the data is handed on, so a full pipe holds the sender back.
      stdin.write(data, (err) => (err ? reject(err) : resolve()));
    });
  }

  /** Stops the server and everything it started; resolves once it has exited. */
  async close(): Promise<void> {
    const child = this.#child;
    if (!child || child.pid === undefined || this.#closed) {
      await this.#exited;
      return;
    }
    this.#closed = true;
    const pid = child.pid;
    child.stdin?.end();
    this.#signal(pid, 'SIGTERM');
    // What the server started gets SIGKILL too, even when the server itself has already exited; the timer keeps
    // a bridge that is shutting down alive until then.
    setTimeout(() => this.#signal(pid, 'SIGKILL'), STOP_GRACE_MS);
    await this.#exited;
  }

  #signal(pid: number, signal: NodeJS.Signals): void {
    try {
      if (this.#platform === 'win32') {
        // taskkill ends the whole tree; it has no gentler form for console programs.
        // By its full path: a bare name is looked up in the current folder first.
        const taskkill = win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
        if (signal === 'SIGTERM')
          spawn(taskkill, ['/T', '/F', '/PID', String(pid)], {
            stdio: 'ignore',
            windowsHide: true,
          }).on('error', () => undefined);
        return;
      }
      (this.#opts.killGroup ?? ((p, s) => process.kill(-p, s)))(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

/** A start failure, with what to do about the usual one: a command not found through the short `PATH`. */
export function startError(command: string, err: NodeJS.ErrnoException): string {
  if (err.code === 'ENOENT') {
    return (
      `${command} was not found. Local servers get a minimal PATH, and clients such as Claude Desktop start ` +
      `${DISPLAY_NAME} with a short one: give the command's absolute path (for example /opt/homebrew/bin/npx).`
    );
  }
  if (err.code === 'EACCES') return `${command} can't be run: it is not executable by you`;
  return `${command} could not be started: ${err.message}`;
}

/** Failures within this window count towards giving up. */
export const FAILURE_WINDOW_MS = 10 * 60 * 1000;
/** After this many failures within the window, a server stays stopped until the bridge restarts. */
export const MAX_FAILURES = 5;
/** The wait before the first restart; it doubles with each failure in the window, up to MAX_RESTART_DELAY_MS. */
export const FIRST_RESTART_DELAY_MS = 1_000;
export const MAX_RESTART_DELAY_MS = 60_000;

/**
 * When a local server may start again after it failed (exited, broke the protocol, or could not start): after
 * 1, 2, 4, … seconds, up to 60; after 5 failures within 10 minutes, not at all.
 */
export class RestartPolicy {
  #failures: number[] = [];
  #last: string | undefined;
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** A failure, with what went wrong (for the error once the server is given up). */
  failed(reason: string): void {
    const now = this.#now();
    this.#failures = [...this.#failures.filter((t) => now - t < FAILURE_WINDOW_MS), now];
    this.#last = reason;
  }

  /** The failures within the window. */
  get recent(): number {
    const now = this.#now();
    return this.#failures.filter((t) => now - t < FAILURE_WINDOW_MS).length;
  }

  /** Why the server stays stopped, if it has failed too often. */
  get givenUp(): string | undefined {
    if (this.recent < MAX_FAILURES) return undefined;
    return `it failed ${MAX_FAILURES} times within ${FAILURE_WINDOW_MS / 60_000} minutes and stays stopped until ${DISPLAY_NAME} restarts; the last failure: ${this.#last ?? 'unknown'}`;
  }

  /** How long to wait before starting the server again (0 when it may start now). */
  get delayMs(): number {
    const count = this.recent;
    if (!count) return 0;
    const delay = Math.min(FIRST_RESTART_DELAY_MS * 2 ** (count - 1), MAX_RESTART_DELAY_MS);
    return Math.max(0, this.#failures.at(-1)! + delay - this.#now());
  }
}

/** cmd.exe's special characters, escaped with ^ (as the cross-spawn package does). */
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;
/** npm's command shims, which pass their arguments through cmd.exe a second time. */
const CMD_SHIM = /node_modules[\\/].bin[\\/][^\\/]+\.cmd$/i;

/** One argument for cmd.exe: quoted for the program, then its special characters escaped (twice for npm's shims). */
export function cmdArgument(arg: string, twice: boolean): string {
  let quoted = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  quoted = `"${quoted}"`.replace(CMD_META, '^$1');
  return twice ? quoted.replace(CMD_META, '^$1') : quoted;
}

/** Variables by name, ignoring case as Windows does. */
function windowsVar(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key ? env[key] : undefined;
}

/**
 * How to start `command` on Windows. Node can't start a batch file (`npx.cmd`, `.bat`) without a shell, so one
 * found through PATH and PATHEXT runs through cmd.exe, with every argument escaped; anything else starts as is.
 */
export function windowsCommand(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string | undefined,
  exists: (path: string) => boolean,
): { file: string; args: string[]; verbatim?: boolean } {
  const exts = (windowsVar(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const candidates = (base: string): string[] => (extname(base) ? [base] : exts.map((e) => base + e));
  const hasDir = /[\\/]/.test(command);
  const dirs = hasDir ? [win32.isAbsolute(command) || isAbsolute(command) ? '' : (cwd ?? process.cwd())] : (windowsVar(env, 'PATH') ?? '').split(';').filter(Boolean);
  let found: string | undefined;
  for (const dir of dirs) {
    found = candidates(dir ? win32.join(dir, command) : command).find((c) => exists(c));
    if (found) break;
  }
  if (!found || !/\.(cmd|bat)$/i.test(found)) return { file: found ?? command, args: [...args] };
  const twice = CMD_SHIM.test(found);
  const line = [win32.normalize(found).replace(CMD_META, '^$1'), ...args.map((a) => cmdArgument(a, twice))].join(' ');
  return { file: windowsVar(env, 'COMSPEC') ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
}
