/**
 * Which agents and sites the bridge loads in this client environment, from two
 * environment variables only (see docs/design/multi-site-mcp-router.md):
 *
 * - `PTC_ENABLED`: `true` (default) or `false`;
 * - `PTC_ENV`: an environment named in the profile file; default `default`.
 *
 * (`A2A_BRIDGE_ENABLED` and `A2A_BRIDGE_ENV`, their names before the rename, are read when they aren't set.)
 *
 * An environment is a list of selectors, defined by whoever writes the profile:
 * `<agent>`, `<agent>:<site>`, `tag:<tag>`, and `!<selector>` to exclude.
 * Activation only ever narrows the profiles: it adds no agent, site or URL.
 */
import { setting } from './config.ts';
import { findSite, type AgentProfile, type Profiles } from './profiles.ts';
import { DISPLAY_NAME } from './meta.ts';

export const ENABLED_VAR = 'PTC_ENABLED';
export const ENV_VAR = 'PTC_ENV';
export const DEFAULT_ENVIRONMENT = 'default';

export interface Activation {
  /** The profiles to serve: inactive agents removed, inactive sites dropped from the rest. */
  profiles: Profiles;
  /** The environment loaded, when one was. */
  environment?: string;
  /** How it was chosen, for the server instructions. */
  source?: 'variable' | 'default';
  /** The variable that chose it (`PTC_ENV`, or `A2A_BRIDGE_ENV` from before the rename), when one did. */
  variable?: string;
  /** Why nothing loads, when nothing does: told to the model and logged. */
  disabled?: string;
  /** Problems worth logging: selectors that match nothing. */
  warnings: string[];
}

/** An agent's active sites; `true` for an agent without sites that is active. */
type Selection = Map<string, Set<string> | true>;

/** The agents and sites one selector matches. */
function match(profiles: Profiles, selector: string): Selection {
  const out: Selection = new Map();
  const all = (p: AgentProfile): void => {
    out.set(p.name, p.sites.length ? new Set(p.sites) : true);
  };
  if (selector.startsWith('tag:')) {
    const tag = selector.slice(4).trim().toLowerCase();
    for (const p of profiles.agents.values()) {
      if (p.tags.includes(tag)) all(p);
      else if (p.namedSites) {
        const sites = p.sites.filter((s) => p.namedSites!.get(s)?.tags.includes(tag));
        if (sites.length) out.set(p.name, new Set(sites));
      }
    }
    return out;
  }
  const colon = selector.indexOf(':');
  const agent = colon < 0 ? selector : selector.slice(0, colon);
  const profile = profiles.agents.get(agent);
  if (!profile) return out;
  if (colon < 0) {
    all(profile);
    return out;
  }
  const site = findSite(profile, selector.slice(colon + 1));
  if (site) out.set(profile.name, new Set([site]));
  return out;
}

function merge(into: Selection, from: Selection): void {
  for (const [agent, sites] of from) {
    const current = into.get(agent);
    if (sites === true || current === undefined) into.set(agent, sites === true ? true : new Set(sites));
    else if (current !== true) for (const s of sites) current.add(s);
  }
}

function subtract(from: Selection, removed: Selection, profiles: Profiles): void {
  for (const [agent, sites] of removed) {
    const current = from.get(agent);
    if (current === undefined) continue;
    if (sites === true) {
      from.delete(agent);
      continue;
    }
    const left = new Set(current === true ? profiles.agents.get(agent)!.sites : current);
    for (const s of sites) left.delete(s);
    if (left.size) from.set(agent, left);
    else from.delete(agent);
  }
}

/** The agents and sites a selector list activates, with a warning for each selector that matches nothing. */
export function select(profiles: Profiles, selectors: string): { selection: Selection; warnings: string[] } {
  const included: Selection = new Map();
  const excluded: Selection = new Map();
  const warnings: string[] = [];
  for (const raw of selectors.split(',')) {
    const item = raw.trim();
    if (!item) continue;
    const negated = item.startsWith('!');
    const selector = (negated ? item.slice(1) : item).trim();
    const matched = match(profiles, selector);
    if (!matched.size) warnings.push(`"${item}" matches no agent or site`);
    merge(negated ? excluded : included, matched);
  }
  subtract(included, excluded, profiles);
  return { selection: included, warnings };
}

/** Profiles narrowed to a selection; the default agent moves to the first active A2A agent if it is inactive. */
function narrow(profiles: Profiles, selection: Selection): Profiles {
  const agents = new Map<string, AgentProfile>();
  for (const [name, profile] of profiles.agents) {
    const sites = selection.get(name);
    if (sites === undefined) continue;
    if (sites === true || sites.size === profile.sites.length) {
      agents.set(name, profile);
      continue;
    }
    const kept = profile.sites.filter((s) => sites.has(s));
    agents.set(name, {
      ...profile,
      sites: kept,
      sitesFixed: true,
      ...(profile.defaultSite && !kept.includes(profile.defaultSite) ? { defaultSite: undefined } : {}),
    });
  }
  const a2a = [...agents.values()].filter((p) => p.mcpMode !== 'plain').map((p) => p.name);
  const defaultAgent = agents.has(profiles.defaultAgent) ? profiles.defaultAgent : (a2a[0] ?? profiles.defaultAgent);
  return { ...profiles, defaultAgent, agents };
}

const none = (profiles: Profiles, disabled: string, warnings: string[] = []): Activation => ({
  profiles: { ...profiles, agents: new Map() },
  disabled,
  warnings,
});

/** What to load, from `PTC_ENABLED` and `PTC_ENV`. */
export function activate(profiles: Profiles, env: NodeJS.ProcessEnv = process.env): Activation {
  const enabledSetting = setting(env, 'ENABLED');
  const enabled = (enabledSetting.value ?? '').trim().toLowerCase();
  if (enabled === 'false') return none(profiles, `${enabledSetting.variable}=false`);
  if (enabled !== '' && enabled !== 'true') {
    return none(profiles, `${enabledSetting.variable} is "${(enabledSetting.value ?? '').slice(0, 40)}", not true or false`);
  }
  const environments = profiles.environments ?? {};
  const envSetting = setting(env, 'ENV');
  const requested = (envSetting.value ?? '').trim().toLowerCase();
  if (!requested) {
    if (!Object.hasOwn(environments, DEFAULT_ENVIRONMENT)) return { profiles, warnings: [] };
    const { selection, warnings } = select(profiles, environments[DEFAULT_ENVIRONMENT]!);
    return { profiles: narrow(profiles, selection), environment: DEFAULT_ENVIRONMENT, source: 'default', warnings };
  }
  if (!Object.hasOwn(environments, requested)) {
    const known = Object.keys(environments);
    return none(profiles, `${envSetting.variable}=${requested.slice(0, 64)} matches no environment in the profile${known.length ? ` (it has: ${known.join(', ')})` : ' (it defines none)'}`);
  }
  const { selection, warnings } = select(profiles, environments[requested]!);
  return { profiles: narrow(profiles, selection), environment: requested, source: 'variable', variable: envSetting.variable, warnings };
}

/** The line for the server instructions: which environment is active, and the others by name. */
export function describeActivation(activation: Activation, all: Profiles): string | undefined {
  const names = Object.keys(all.environments ?? {});
  if (activation.disabled) return `${DISPLAY_NAME} loads no agents in this environment: ${activation.disabled}.`;
  if (!activation.environment) return undefined;
  const others = names.filter((n) => n !== activation.environment);
  const how = activation.source === 'variable' ? (activation.variable ?? ENV_VAR) : `the default; set ${ENV_VAR} to choose another`;
  return (
    `Environment: ${activation.environment} (${how}).` +
    (others.length ? ` Other environments in the profile: ${others.join(', ')}.` : '') +
    ' If the user asks for something these tools do not cover, it may need another environment: say so.'
  );
}
