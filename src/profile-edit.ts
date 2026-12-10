/**
 * `ptc integrations add` (or `agents add`) and `ptc instances add` (docs/design/local-stdio-servers.md, "Adding local servers from the
 * command line"): they write local servers into the profile file for the user, never from the chat. Each reads
 * the file, applies one change, checks the whole file with the schema the server uses, shows the change, and
 * writes it only once the user confirms (or with `--yes`), keeping the previous file as `<file>.bak` and its mode.
 * They refuse a file the user doesn't own, the same rule that decides whether local servers run at all.
 */
import { randomBytes } from 'node:crypto';
import { copyFile, open, rename } from 'node:fs/promises';
import { checkEnvironments } from './activation.ts';
import { localServersRefused, type OwnershipDeps } from './local.ts';
import { checkLocalServers, integrationsKey, parseProfiles, readProfileFile, realOwnership } from './profiles.ts';

type Json = Record<string, unknown>;

/** What both commands take besides the parameters after `--`. */
export interface LocalOptions {
  description?: string;
  /** `--var NAME=value`. */
  env: Record<string, string>;
  /** `--secret-var NAME=PTC_SECRET_…`. */
  secretEnv: Record<string, string>;
  cwd?: string;
  /** `--no-inherit-args` (instances only). */
  noInheritArgs?: boolean;
  /** `--environment <name>` (instances only): the environment's own instance. */
  environment?: string;
  replace?: boolean;
  yes?: boolean;
  /** Everything after `--`. */
  rest: string[];
}

const usage = {
  agents: 'Usage: integrations add <name> [--description <text>] [--var NAME=value]... [--secret-var NAME=PTC_SECRET_...]... [--cwd <folder>] [--replace] [--yes] -- <command> [args...]',
  instances:
    'Usage: instances add <agent> (<name> | --environment <environment>) [--var NAME=value]... [--secret-var NAME=PTC_SECRET_...]... [--cwd <folder>] [--no-inherit-args] [--replace] [--yes] [-- args...]',
};

/** Reads the options; everything after `--` is kept as given, one item per word (the shell has split it). */
export function parseLocalOptions(args: string[], kind: keyof typeof usage): { positional: string[]; options: LocalOptions } {
  const dash = args.indexOf('--');
  const head = dash === -1 ? args : args.slice(0, dash);
  const options: LocalOptions = { env: {}, secretEnv: {}, rest: dash === -1 ? [] : args.slice(dash + 1) };
  const positional: string[] = [];
  const value = (i: number, flag: string): string => {
    const v = head[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value.\n${usage[kind]}`);
    return v;
  };
  const pair = (text: string, flag: string): [string, string] => {
    const eq = text.indexOf('=');
    if (eq <= 0) throw new Error(`${flag} takes NAME=value, not ${text}`);
    return [text.slice(0, eq), text.slice(eq + 1)];
  };
  for (let i = 0; i < head.length; i++) {
    const arg = head[i]!;
    switch (arg) {
      case '--description':
        if (kind !== 'agents') throw new Error(`--description is for integrations add.\n${usage[kind]}`);
        options.description = value(i++, arg);
        break;
      case '--var': {
        const [k, v] = pair(value(i++, arg), arg);
        options.env[k] = v;
        break;
      }
      case '--secret-var': {
        const [k, v] = pair(value(i++, arg), arg);
        options.secretEnv[k] = v;
        break;
      }
      case '--cwd':
        options.cwd = value(i++, arg);
        break;
      case '--environment':
        if (kind !== 'instances') throw new Error(`--environment is for instances add.\n${usage[kind]}`);
        options.environment = value(i++, arg);
        break;
      case '--no-inherit-args':
        if (kind !== 'instances') throw new Error(`--no-inherit-args is for instances add.\n${usage[kind]}`);
        options.noInheritArgs = true;
        break;
      case '--replace':
        options.replace = true;
        break;
      case '--yes':
      case '-y':
        options.yes = true;
        break;
      default:
        if (arg.startsWith('-')) throw new Error(`Unknown option ${arg}.\n${usage[kind]}`);
        positional.push(arg);
    }
  }
  return { positional, options };
}

/** The local server fields of the options, leaving out what isn't given. */
function serverFields(o: LocalOptions): Json {
  return {
    ...(Object.keys(o.env).length ? { env: o.env } : {}),
    ...(Object.keys(o.secretEnv).length ? { secretEnv: o.secretEnv } : {}),
    ...(o.cwd ? { cwd: o.cwd } : {}),
  };
}

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A change to the profile: the new file, and what changed, as before/after for showing. */
export interface ProfileChange {
  raw: Json;
  what: string;
  before: unknown;
  after: unknown;
}

/** `integrations add <name> … -- <command> [args…]`: a local server with its command and shared parameters. */
export function addLocalIntegration(raw: Json, agent: string, o: LocalOptions): ProfileChange {
  const [command, ...args] = o.rest;
  if (!command) throw new Error(`Give the command after --.\n${usage.agents}`);
  const key = integrationsKey(raw);
  const agents = isObject(raw[key]) ? raw[key] : {};
  const before = agents[agent];
  if (before !== undefined && !o.replace) throw new Error(`Integration ${agent} already exists; pass --replace to replace it`);
  const after: Json = {
    mcpMode: 'plain',
    ...(o.description ? { description: o.description } : {}),
    mcpTools: { command, ...(args.length ? { args } : {}), ...serverFields(o) },
    // Its named instances stay when the agent is replaced.
    ...(isObject(before) && isObject(before.instances) ? { instances: before.instances } : {}),
  };
  return { raw: { ...raw, [key]: { ...agents, [agent]: after } }, what: `${key}.${agent}`, before, after };
}

/** Adds `agent` to an environment's selectors, unless it is there already. */
function withSelector(select: string, agent: string): string {
  const selectors = select
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (selectors.some((s) => s.toLowerCase() === agent.toLowerCase())) return select;
  return [...selectors, agent].join(', ');
}

/**
 * `instances add <agent> <name> …` (a named instance on the agent) or `instances add <agent> --environment <env> …`
 * (the environment's own instance, with the agent added to its `select`; a string environment becomes an object).
 */
export function addInstance(raw: Json, agent: string, name: string | undefined, o: LocalOptions): ProfileChange {
  if (!name === !o.environment) throw new Error(`Give either an instance name or --environment.\n${usage.instances}`);
  const key = integrationsKey(raw);
  const agents = isObject(raw[key]) ? raw[key] : {};
  const entry = agents[agent];
  if (!isObject(entry)) throw new Error(`There is no integration ${agent} in the profile file; add it with integrations add first`);
  const instance: Json = {
    ...(o.rest.length ? { args: o.rest } : {}),
    ...(o.noInheritArgs ? { inheritArgs: false } : {}),
    ...serverFields(o),
  };
  if (name) {
    const instances = isObject(entry.instances) ? entry.instances : {};
    const before = instances[name];
    if (before !== undefined && !o.replace) throw new Error(`Agent ${agent} already has an instance ${name}; pass --replace to replace it`);
    const updated = { ...entry, instances: { ...instances, [name]: instance } };
    return { raw: { ...raw, [key]: { ...agents, [agent]: updated } }, what: `${key}.${agent}.instances.${name}`, before, after: instance };
  }
  const environment = o.environment!;
  const environments = isObject(raw.environments) ? raw.environments : {};
  const before = environments[environment];
  let after: Json;
  if (before === undefined) after = { select: agent, instances: { [agent]: instance } };
  else if (typeof before === 'string') after = { select: withSelector(before, agent), instances: { [agent]: instance } };
  else if (isObject(before)) {
    const own = isObject(before.instances) ? before.instances : {};
    if (own[agent] !== undefined && !o.replace) throw new Error(`Environment ${environment} already has its own instance of ${agent}; pass --replace to replace it`);
    after = { ...before, select: withSelector(typeof before.select === 'string' ? before.select : '', agent), instances: { ...own, [agent]: instance } };
  } else throw new Error(`environments.${environment} is neither a string nor an object`);
  return { raw: { ...raw, environments: { ...environments, [environment]: after } }, what: `environments.${environment}`, before, after };
}

/** The change as the user sees it before confirming. */
export function describeChange(file: string, change: ProfileChange): string {
  const show = (v: unknown): string => JSON.stringify(v, null, 2).replace(/^/gm, '    ');
  return [
    `In ${file}, ${change.what}:`,
    change.before === undefined ? '  (new)' : `  before:\n${show(change.before)}`,
    `  after:\n${show(change.after)}`,
  ].join('\n');
}

export interface EditDeps {
  ownership?: OwnershipDeps;
  /** Asks the user to confirm (true to write). */
  confirm: (question: string) => Promise<boolean>;
  /** Where the change and the result are shown (stderr). */
  show: (text: string) => void;
}

/**
 * Applies one change to the profile file: refused for a file the user doesn't own (or that is missing), checked
 * with the server's schema, shown, and written after confirmation, with the previous file kept as `<file>.bak`.
 * Returns whether the file was written.
 */
export async function editProfileFile(file: string, change: (raw: Json) => ProfileChange, { yes = false, ...deps }: EditDeps & { yes?: boolean }): Promise<boolean> {
  const ownership = deps.ownership ?? realOwnership();
  const read = await readProfileFile(file);
  if (!read) throw new Error(`There is no profile file at ${file}; "init" writes a starter one`);
  const { text, stats } = read;
  // The file read is the one checked (and written below, at its real path).
  const refused = await localServersRefused(file, ownership, stats);
  if (refused) throw new Error(`Not changing ${file}: ${refused}`);
  const current: unknown = JSON.parse(text);
  if (!isObject(current)) throw new Error(`${file} does not hold a JSON object`);
  const result = change(current);
  // The same checks the server makes when it starts.
  const profiles = await checkLocalServers(parseProfiles(result.raw, file), file, ownership, stats);
  checkEnvironments(profiles, file);
  deps.show(describeChange(file, result));
  if (!yes && !(await deps.confirm(`Write this change to ${file}?`))) {
    deps.show('Nothing was written.');
    return false;
  }
  // A symlinked profile file stays a link: the file it points to is the one replaced.
  const target = ownership.realpath ? await ownership.realpath(file) : file;
  const mode = stats.mode & 0o777;
  await copyFile(target, `${target}.bak`);
  const temp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  const handle = await open(temp, 'wx', mode);
  try {
    await handle.writeFile(`${JSON.stringify(result.raw, null, 2)}\n`);
    await handle.chmod(mode);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, target);
  deps.show(`Wrote ${file} (the previous file is ${file}.bak). The next start of the server uses it.`);
  return true;
}
