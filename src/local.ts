/**
 * Local MCP servers: plain-mode agents that are a program the bridge starts and talks to over stdio,
 * instead of a URL (see docs/design/local-stdio-servers.md). This module holds their profile schema,
 * the rule for which profile files may start programs, and the environment a server is started with.
 */
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Stats } from 'node:fs';
import { DEFAULT_INHERITED_ENV_VARS } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { setting } from './config.ts';

/** One line of a command: no NUL bytes, which can't be passed to a program. */
const commandText = (max: number) =>
  z
    .string()
    .max(max)
    .refine((s) => !s.includes('\0'), 'must not contain NUL characters');

/** An environment variable a local server reads. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const envName = z.string().regex(ENV_NAME, 'must be an environment variable name (letters, digits and _, not starting with a digit)');
/** Secrets come only from these variables of the bridge's own environment (as in profiles.ts). */
const SECRET_ENV = /^(?:PTC_SECRET_|A2A_BRIDGE_SECRET_)[A-Z0-9_]+$/;
const secretSource = z.string().regex(SECRET_ENV, 'must name an environment variable PTC_SECRET_* (or A2A_BRIDGE_SECRET_*)');

const MAX_ARGS = 100;
const MAX_ENV = 50;

/**
 * Placeholders in a local server's `args`, `env` values and `cwd`, filled when the server starts:
 * `${NAME}` is the bridge's environment variable NAME, `${NAME:-fallback}` the fallback when NAME is unset or
 * empty, and `${workspaceFolder}` the client's workspace folder (see `workspaceFolderFrom`). `$${` is a literal `${`.
 */
const PLACEHOLDER = /\$\$\{|\$\{([^}]*)\}/g;
const PLACEHOLDER_BODY = /^([A-Za-z_][A-Za-z0-9_]{0,127})(?::-(.*))?$/s;
/** Filled from the client, not the environment. */
export const WORKSPACE_FOLDER = 'workspaceFolder';
/** Secrets reach a server only through `secretEnv`, never in a command line other processes can read. */
const SECRET_PLACEHOLDER = /^(?:PTC_SECRET_|A2A_BRIDGE_SECRET_)/i;

/** Why a value's placeholders can't be used, if they can't. */
export function placeholderProblem(text: string): string | undefined {
  const opened = text.replace(PLACEHOLDER, '').indexOf('${');
  if (opened !== -1) return 'has a "${" without a closing "}" (write $${ for a literal one)';
  for (const [whole, body] of text.matchAll(PLACEHOLDER)) {
    if (whole === '$${') continue;
    const name = PLACEHOLDER_BODY.exec(body!)?.[1];
    if (!name) return `has "${whole}", which is not \${NAME} or \${NAME:-fallback}`;
    if (body!.includes('${')) return `has "${whole}}": a fallback can't hold another placeholder`;
    if (SECRET_PLACEHOLDER.test(name)) return `uses ${name} in "${whole}": secrets go in secretEnv, not in placeholders`;
  }
  return undefined;
}
const templated = (max: number) =>
  commandText(max).superRefine((text, ctx) => {
    const problem = placeholderProblem(text);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  });

/** A path that is absolute, starts with `~/` (the home folder), or starts with a placeholder. */
const folder = templated(1024).refine(
  (p) => p === '~' || p.startsWith('~/') || p.startsWith('${') || isAbsolute(p),
  'must be an absolute path (or start with ~/ or a placeholder such as ${workspaceFolder})',
);

const args = z.array(templated(4096)).max(MAX_ARGS);
const env = z.record(envName, templated(4096)).refine((e) => Object.keys(e).length <= MAX_ENV, `at most ${MAX_ENV} variables`);
const secretEnv = z.record(envName, secretSource).refine((e) => Object.keys(e).length <= MAX_ENV, `at most ${MAX_ENV} variables`);

/** The fields of `mcpTools` that describe a local server. */
export const LocalServerFields = {
  /** The program to run. Found through `PATH`, or an absolute path. No shell is involved. */
  command: commandText(1024).min(1).optional(),
  /** Its parameters, passed as they are; `~/` at the start of one is the home folder. */
  args: args.optional(),
  /** Plain environment variables for it. */
  env: env.optional(),
  /** Environment variables for it, each read from a `PTC_SECRET_*` variable of the bridge. */
  secretEnv: secretEnv.optional(),
  /** Its working folder. */
  cwd: folder.optional(),
};
/** `mcpTools` fields only a local server takes, and only a remote one. */
export const LOCAL_ONLY_TOOL_FIELDS = ['command', 'args', 'env', 'secretEnv', 'cwd'] as const;
export const REMOTE_ONLY_TOOL_FIELDS = ['version', 'toolPrefix', 'toolSuffix', 'tools'] as const;

/** A setup of a local server: its own parameters on top of the agent's. */
export const InstanceSchema = z
  .object({
    /** Added after the agent's `args`, or replacing them with `inheritArgs: false`. */
    args: args.optional(),
    inheritArgs: z.boolean().optional(),
    /** Merged over the agent's. */
    env: env.optional(),
    secretEnv: secretEnv.optional(),
    /** Replaces the agent's. */
    cwd: folder.optional(),
  })
  .strict();
export type LocalInstance = z.infer<typeof InstanceSchema>;

/** Instance names, as in `filesystem:inbox`. */
export const INSTANCE_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const MAX_INSTANCES = 20;

export interface LocalServer {
  command: string;
  args: string[];
  env: Record<string, string>;
  secretEnv: Record<string, string>;
  cwd?: string;
}

/** A local server's command line in one environment. */
export interface LocalRun extends LocalServer {
  /** The named instance; unset for the environment's own instance or the agent's own parameters. */
  instance?: string;
  source: 'agent' | 'named' | 'environment';
}

/** The local server of an agent's `mcpTools`, checked. */
export function localServer(input: { command?: string; args?: string[]; env?: Record<string, string>; secretEnv?: Record<string, string>; cwd?: string }): LocalServer {
  return {
    command: input.command!,
    args: input.args ?? [],
    env: input.env ?? {},
    secretEnv: input.secretEnv ?? {},
    ...(input.cwd ? { cwd: input.cwd } : {}),
  };
}

/** An agent's named instances, checked. */
export function namedInstances(owner: string, input: Record<string, LocalInstance>): Map<string, LocalInstance> {
  const names = Object.keys(input);
  if (names.length > MAX_INSTANCES) throw new Error(`${owner}: at most ${MAX_INSTANCES} instances`);
  for (const name of names) {
    if (!INSTANCE_NAME.test(name)) throw new Error(`${owner}: instance name "${name}" must be 1-32 lowercase letters, digits and -, starting with a letter or digit`);
  }
  return new Map(Object.entries(input));
}

/** `~` or `~/…` at the start of a value is the home folder; nothing else is expanded. */
export function expandHome(value: string, home: string = homedir()): string {
  if (value === '~') return home;
  return value.startsWith('~/') ? join(home, value.slice(2)) : value;
}

/** The command line an instance (or none) gives a local server, with `~/` expanded. */
export function localRun(
  server: LocalServer,
  instance: LocalInstance | undefined,
  source: LocalRun['source'],
  name?: string,
  home: string = homedir(),
): LocalRun {
  const args = instance?.inheritArgs === false ? (instance.args ?? []) : [...server.args, ...(instance?.args ?? [])];
  const cwd = instance?.cwd ?? server.cwd;
  return {
    command: expandHome(server.command, home),
    args: args.map((a) => expandHome(a, home)),
    env: { ...server.env, ...instance?.env },
    secretEnv: { ...server.secretEnv, ...instance?.secretEnv },
    ...(cwd ? { cwd: expandHome(cwd, home) } : {}),
    ...(name ? { instance: name } : {}),
    source,
  };
}

/**
 * The client's workspace folder: its first `file:` root (MCP roots, the protocol's way to name the folders a client
 * works in) that is a local folder other than the file system's root or the home folder, which would hand a
 * server far more than one project. Not the folder the bridge was started in: GUI clients start servers in
 * their own install or system folders. Claude Code gives the session's folder; Claude Desktop gives none.
 */
export function workspaceFolderFrom(roots: readonly string[] | undefined, home: string = homedir()): string | undefined {
  for (const uri of roots ?? []) {
    if (!uri.startsWith('file:')) continue;
    let path: string;
    try {
      path = resolve(fileURLToPath(uri));
    } catch {
      // Not a local path on this system (a file URL with a host): the next one may be.
      continue;
    }
    // A network share (\\host\share on Windows) is not a local folder.
    if (path.startsWith('\\\\')) continue;
    if (path === parse(path).root || path === resolve(home)) continue;
    return path;
  }
  return undefined;
}

/**
 * Fills one value's placeholders, or says which one is unset. `$${` gives `${`; an environment variable that is
 * set but empty counts as unset, as in a shell's `${NAME:-fallback}`.
 */
export function fillPlaceholders(text: string, env: NodeJS.ProcessEnv, workspaceFolder: string | undefined): { value: string } | { unset: string } {
  let unset: string | undefined;
  const value = text.replace(PLACEHOLDER, (whole, body: string | undefined) => {
    if (whole === '$${') return '${';
    const [, name, fallback] = PLACEHOLDER_BODY.exec(body!)!;
    if (SECRET_PLACEHOLDER.test(name!)) throw new Error(`${whole}: secrets go in secretEnv, not in placeholders`);
    const found = name === WORKSPACE_FOLDER ? workspaceFolder : env[name!] || undefined;
    if (found !== undefined) return found;
    if (fallback !== undefined) return fallback;
    unset ??= name;
    return '';
  });
  return unset === undefined ? { value } : { unset };
}

/**
 * A local server's command line with its placeholders filled. An argument or variable with a placeholder that is
 * unset (and has no fallback) is left out, and so is such a working folder, each with a note: a folder that
 * only some clients have (`${workspaceFolder}`) is then simply not passed where there is none.
 */
export function fillRun(run: LocalRun, env: NodeJS.ProcessEnv, workspaceFolder: string | undefined): { run: LocalRun; notes: string[] } {
  const notes: string[] = [];
  const fill = (text: string, what: string): string | undefined => {
    const filled = fillPlaceholders(text, env, workspaceFolder);
    if ('value' in filled) return filled.value;
    notes.push(`${what} left out: ${filled.unset === WORKSPACE_FOLDER ? 'the client gave no workspace folder' : `${filled.unset} is not set`}`);
    return undefined;
  };
  const args = run.args.flatMap((arg) => fill(arg, `argument "${arg}"`) ?? []);
  const vars: Record<string, string> = {};
  for (const [name, text] of Object.entries(run.env)) {
    const value = fill(text, `variable ${name}`);
    if (value !== undefined) vars[name] = value;
  }
  const { cwd: _cwd, ...rest } = run;
  const cwd = run.cwd === undefined ? undefined : fill(run.cwd, `working folder "${run.cwd}"`);
  if (cwd !== undefined && !isAbsolute(cwd)) throw new Error(`The working folder "${run.cwd}" is "${cwd}", which is not an absolute path`);
  return { run: { ...rest, args, env: vars, ...(cwd !== undefined ? { cwd } : {}) }, notes };
}

/** Flags whose value is a credential: `--token`, `--api-key`, `--password`, `--client-secret` and the like. */
const SECRET_FLAG = /^--?[\w-]*(?:token|password|passwd|pwd|secret|api[-_]?key|access[-_]?key|private[-_]?key|credentials?|auth)[\w-]*$/i;

/**
 * Arguments as shown, with what is likely a credential hidden: the user info of URLs (`postgresql://user:pass@host`)
 * and the values of SECRET_FLAG flags, given as `--token=x` or as the next argument.
 */
export function shownArgs(args: readonly string[]): string[] {
  return args.map((arg, i) => {
    const eq = arg.indexOf('=');
    if (eq > 0 && SECRET_FLAG.test(arg.slice(0, eq))) return `${arg.slice(0, eq)}=***`;
    const previous = args[i - 1];
    if (previous !== undefined && !previous.includes('=') && SECRET_FLAG.test(previous) && !arg.startsWith('-')) return '***';
    return arg.replace(/([a-z][a-z0-9+.-]*:\/\/)[^@/\s]+@/gi, '$1***@');
  });
}

/**
 * The command line for logs and `list_agents`: arguments with spaces or quotes are quoted, and likely credentials
 * hidden (see shownArgs). Never the environment's values.
 */
export function describeRun(run: LocalRun): string {
  const quote = (a: string): string => (a === '' || /[\s"'\\]/.test(a) ? JSON.stringify(a) : a);
  const line = [run.command, ...shownArgs(run.args)].map(quote).join(' ');
  const names = [...Object.keys(run.env), ...Object.keys(run.secretEnv)];
  return line + (run.cwd ? ` (in ${run.cwd})` : '') + (names.length ? ` (with ${[...new Set(names)].join(', ')} set)` : '');
}

/**
 * The environment a local server starts with: only the variables the MCP SDK passes by default (HOME, PATH and a
 * few more), the agent's `env`, and its `secretEnv` read from the bridge's `PTC_SECRET_*` variables. Never the
 * bridge's whole environment, which may hold other secrets.
 */
export function childEnvironment(run: LocalRun, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of DEFAULT_INHERITED_ENV_VARS) {
    const value = source[key];
    // As the SDK does: skip values that look like exported shell functions.
    if (value !== undefined && !value.startsWith('()')) out[key] = value;
  }
  Object.assign(out, run.env);
  for (const [name, from] of Object.entries(run.secretEnv)) {
    if (!SECRET_ENV.test(from)) throw new Error(`Secrets must come from PTC_SECRET_* (or A2A_BRIDGE_SECRET_*) variables, not ${from}`);
    const value = source[from];
    if (!value) throw new Error(`Environment variable ${from} is not set (needed for ${name})`);
    out[name] = value;
  }
  return out;
}

/** What the ownership check reads, injectable for tests. */
export interface OwnershipDeps {
  stat: (path: string) => Promise<Pick<Stats, 'uid' | 'mode'> & Partial<Pick<Stats, 'dev' | 'ino'>>>;
  /** The file's real path, symlinks resolved (default: the path as given). */
  realpath?: (path: string) => Promise<string>;
  /** The current user's id; undefined where there is none (Windows). */
  uid: number | undefined;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
}

/** Group or others may write. */
const writableByOthers = (mode: number): boolean => (mode & 0o022) !== 0;

/** Others may write, and it isn't a sticky folder (like /tmp, where only an entry's owner may replace it). */
const openToOthers = (mode: number, folder: boolean): boolean => writableByOthers(mode) && !(folder && (mode & 0o1000) !== 0);

/**
 * Why the local servers of a profile file may not run, or undefined when they may. A profile file can point to
 * one an administrator shares; only a file the user alone controls may start programs, as OpenSSH's StrictModes
 * asks of its files. So the file must belong to the user and be writable only by them, and so must every folder
 * from its real location (symlinks resolved) up to the root, where root may own a folder too. `opened` are the
 * stats of the file as it was read (`fstat` of the descriptor), so that what is checked is what was read.
 * On Windows, where file ownership isn't checked this way, `PTC_LOCAL_SERVERS=1` allows them instead.
 */
export async function localServersRefused(
  file: string,
  deps: OwnershipDeps,
  opened?: Pick<Stats, 'uid' | 'mode'> & Partial<Pick<Stats, 'dev' | 'ino'>>,
): Promise<string | undefined> {
  if (deps.platform === 'win32' || deps.uid === undefined) {
    const { value, variable } = setting(deps.env, 'LOCAL_SERVERS');
    const on = ['1', 'true', 'yes', 'on'].includes((value ?? '').trim().toLowerCase());
    return on ? undefined : `on this system, local servers run only when ${variable}=1 is set`;
  }
  const what = `the profile file (${file})`;
  try {
    const stats = opened ?? (await deps.stat(file));
    if (stats.uid !== deps.uid) return `${what} belongs to another user`;
    if (writableByOthers(stats.mode)) return `other users can change ${what}; make it writable only by you (chmod go-w)`;
    const real = deps.realpath ? await deps.realpath(file) : file;
    if (opened && deps.realpath) {
      // The file read must be the one found at its real path now; else it was replaced in between.
      const now = await deps.stat(real);
      if (now.ino !== opened.ino || now.dev !== opened.dev) return `${what} was replaced while it was read`;
    }
    for (let folder = dirname(real); ; folder = dirname(folder)) {
      const f = await deps.stat(folder);
      if (f.uid !== deps.uid && f.uid !== 0) return `the folder ${folder}, which holds ${what}, belongs to another user`;
      if (openToOthers(f.mode, true)) return `other users can change the folder ${folder}, which holds ${what}; make it writable only by you (chmod go-w)`;
      if (dirname(folder) === folder) break;
    }
  } catch (err) {
    return `${what} can't be checked: ${(err as Error).message}`;
  }
  return undefined;
}
