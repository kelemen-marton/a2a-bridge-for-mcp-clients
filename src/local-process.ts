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
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { deserializeMessage, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { childEnvironment, describeRun, type LocalRun } from './local.ts';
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
}

/** Process groups of local servers still running, stopped at once if the bridge exits without closing them. */
const running = new Map<number, (pid: number) => void>();
let exitHook = false;
function track(pid: number, stop: (pid: number) => void): void {
  running.set(pid, stop);
  if (exitHook) return;
  exitHook = true;
  // Only synchronous work is possible here: the groups get SIGTERM, with no time left for SIGKILL.
  process.once('exit', () => {
    for (const [p, s] of running) s(p);
  });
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

  constructor(run: LocalRun, opts: LocalTransportOptions) {
    this.#run = run;
    this.#opts = opts;
    this.#platform = opts.platform ?? process.platform;
    this.#log = opts.logLine ?? log;
  }

  /** The child's process id once started. */
  get pid(): number | undefined {
    return this.#child?.pid;
  }

  async start(): Promise<void> {
    if (this.#child) throw new Error(`${this.#opts.label}: already started`);
    const run = this.#run;
    const env = childEnvironment(run, this.#opts.env ?? process.env);
    const spawnFn = this.#opts.spawn ?? spawn;
    const child = spawnFn(run.command, run.args, {
      env,
      ...(run.cwd ? { cwd: run.cwd } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      // Its own process group, so stopping it reaches what it started.
      detached: this.#platform !== 'win32',
    });
    this.#child = child;
    this.#log(`${this.#opts.label}: starting ${describeRun(run)}`);

    const reader = new MessageReader(this.#opts.maxMessageBytes);
    child.stdout!.on('data', (chunk: Buffer) => {
      let messages: JSONRPCMessage[];
      try {
        messages = reader.push(chunk);
      } catch (err) {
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
        if (!this.#closed) this.#log(`${this.#opts.label}: the server exited (${signal ? `signal ${signal}` : `code ${code}`})`);
        this.#closed = true;
        resolve();
        this.onclose?.();
      });
    });

    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => {
        if (child.pid !== undefined) track(child.pid, (pid) => this.#signal(pid, 'SIGTERM'));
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
      const ok = stdin.write(data, (err) => (err ? reject(err) : undefined));
      if (ok) resolve();
      else stdin.once('drain', resolve);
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
    const kill = setTimeout(() => this.#signal(pid, 'SIGKILL'), STOP_GRACE_MS);
    kill.unref();
    await this.#exited;
    clearTimeout(kill);
  }

  #signal(pid: number, signal: NodeJS.Signals): void {
    try {
      if (this.#platform === 'win32') {
        // taskkill ends the whole tree; it has no gentler form for console programs.
        if (signal === 'SIGTERM')
          spawn('taskkill', ['/T', '/F', '/PID', String(pid)], {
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
