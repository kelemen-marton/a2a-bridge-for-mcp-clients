/**
 * Agent addressing: a message that starts with a configured alias (`/engram`,
 * `@engram`) or names a target explicitly is routed to that agent or
 * sub-agent, using the most standard mechanism the receiving agent supports:
 *
 *   1. its own Agent Card / URL (another profile)         — A2A multi-tenancy guidance
 *   2. a v1.0 interface `tenant` declared on its card     — spec §8.3.2
 *   3. an extension declared in `capabilities.extensions` — A2A extensions
 *   4. a text instruction in the message                  — works with any agent
 *
 * Raw profile/target `metadata` (a non-standard, last-resort custom extension)
 * is added on top, whichever route applies.
 */
import type { Routing } from './a2a.ts';
import { declaredExtensions, isV1, tenantEndpoint, type AgentCard, type Endpoint } from './card.ts';
import { sameOrigin } from './http.ts';
import type { AgentProfile, Profiles, Target } from './profiles.ts';

export interface Addressed {
  /** The agent that receives the message (a target's `agent` route already applied). */
  profile: AgentProfile;
  target?: Target;
  /** The text to send: the alias is removed unless the target keeps it. */
  text: string;
}

/** A leading `/name` or `@name` token, followed by whitespace or the end of the message. */
const LEADING_ALIAS = /^\s*([/@][A-Za-z0-9][\w-]*)(?=\s|$)\s*/;

export function leadingAlias(text: string): { alias: string; rest: string } | undefined {
  const match = LEADING_ALIAS.exec(text);
  return match ? { alias: match[1]!.toLowerCase(), rest: text.slice(match[0].length) } : undefined;
}

function findTarget(profiles: Profiles, agent: string | undefined, matches: (t: Target) => boolean) {
  const candidates = agent ? [profiles.agents.get(agent)].filter((p) => p !== undefined) : [...profiles.agents.values()];
  return candidates.flatMap((profile) => profile.targets.filter(matches).map((target) => ({ profile, target })));
}

/** Follows a target's `agent` route to the profile that actually receives the message. */
function receiver(profiles: Profiles, owner: AgentProfile, target: Target): AgentProfile {
  if (!target.agent) return owner;
  const routed = profiles.agents.get(target.agent);
  if (!routed) throw new Error(`Target "${target.name}" routes to unknown agent "${target.agent}"`);
  return routed;
}

/**
 * Decides which agent and target a message goes to.
 * - An explicit `targetName` wins; without `agent` it must be unique across profiles.
 * - Otherwise a leading alias selects a target (and, without `agent`, its agent).
 * - Unknown `/…` or `@…` prefixes are left alone: they may be the agent's own commands.
 */
export function resolveAddressing(
  profiles: Profiles,
  message: string,
  { agent, targetName }: { agent?: string; targetName?: string } = {},
): Addressed {
  const fallback = profiles.agents.get(agent ?? profiles.defaultAgent);
  if (!fallback) throw new Error(`Unknown agent "${agent}"`);

  if (targetName) {
    const found = findTarget(profiles, agent, (t) => t.name === targetName);
    if (found.length === 0) throw new Error(`Unknown target "${targetName}"${agent ? ` for agent "${agent}"` : ''}`);
    if (found.length > 1) {
      throw new Error(`Target "${targetName}" exists for several agents (${found.map((f) => f.profile.name).join(', ')}); pass agent`);
    }
    const { profile, target } = found[0]!;
    // A leading alias of the same target is redundant; drop it the same way.
    const lead = leadingAlias(message);
    const text = lead && target.aliases.includes(lead.alias) && !target.keepAlias ? lead.rest : message;
    return { profile: receiver(profiles, profile, target), target, text: requireText(text, target) };
  }

  const lead = leadingAlias(message);
  if (lead) {
    const found = findTarget(profiles, agent, (t) => t.aliases.includes(lead.alias));
    if (found.length === 1) {
      const { profile, target } = found[0]!;
      return {
        profile: receiver(profiles, profile, target),
        target,
        text: requireText(target.keepAlias ? message : lead.rest, target),
      };
    }
  }
  return { profile: fallback, text: message };
}

function requireText(text: string, target: Target): string {
  if (!text.trim()) throw new Error(`Add a message after the ${target.aliases[0] ?? target.name} alias`);
  return text;
}

export type RouteKind = 'agent' | 'tenant' | 'extension' | 'instruction' | 'none';

export interface RoutePlan {
  route: RouteKind;
  /** Per-request routing for the A2A client (tenant, tenant URL, extensions to activate). */
  routing: Routing;
  /** The text actually sent. */
  text: string;
  /** `message.metadata` to send (extension data plus raw profile/target metadata), if any. */
  metadata?: Record<string, unknown>;
  /** Why a configured standard route was skipped, for the log. */
  notes: string[];
}

export const DEFAULT_INSTRUCTION = '@{target} {message}';

export function renderInstruction(template: string, target: string, message: string): string {
  // One pass, so a `{target}` typed inside the user's message is left alone.
  return template.replace(/\{(message|target)\}/g, (_, key: string) => (key === 'message' ? message : target));
}

/**
 * Picks the route for an addressed message from what the receiving agent
 * advertises. `card` is undefined for profiles with an explicit endpoint:
 * then a configured `tenant` (v1.0) is trusted as is, while an extension,
 * which must be declared, is not used.
 */
export function planRoute(
  addressed: Addressed,
  { card, endpoint }: { card: AgentCard | undefined; endpoint: Endpoint },
): RoutePlan {
  const { profile, target, text } = addressed;
  const notes: string[] = [];
  // Raw metadata: the receiving agent's profile, then the target's (target wins on conflicts).
  const raw = { ...profile.metadata, ...target?.metadata };
  const finish = (plan: Omit<RoutePlan, 'notes' | 'metadata'>, extensionData: Record<string, unknown> = {}): RoutePlan => {
    const metadata = { ...extensionData, ...raw };
    return { ...plan, notes, ...(Object.keys(metadata).length ? { metadata } : {}) };
  };

  if (!target) return finish({ route: 'none', routing: {}, text });
  // 1. own card/URL: already resolved to another profile.
  if (target.agent) return finish({ route: 'agent', routing: {}, text });

  // 2. tenant: declared on the card, by the configured value or the target's name.
  if (isV1(endpoint.version)) {
    const wanted = target.tenant ?? target.name;
    const declared = card ? tenantEndpoint(card, wanted) : undefined;
    // Credentials are bound to the endpoint, so only an interface on its origin is used.
    if (declared && sameOrigin(declared.url, endpoint.url)) {
      return finish({ route: 'tenant', routing: { tenant: wanted, url: declared.url }, text });
    }
    if (declared) notes.push(`tenant "${wanted}" is served from ${declared.url}, not from the agent's own origin`);
    // Without interfaces to check against (no card, or one fetched next to the endpoint,
    // which never supplies interfaces), a configured tenant is trusted as is.
    if (!card?.supportedInterfaces?.length && target.tenant) return finish({ route: 'tenant', routing: { tenant: target.tenant }, text });
    if (target.tenant && !declared) notes.push(`tenant "${target.tenant}" is not declared on the agent card`);
  } else if (target.tenant) {
    notes.push(`tenant routing needs A2A v1.0 or later, but the agent speaks v${endpoint.version}`);
  }

  // 3. extension: only when the card declares it. Data goes under `<uri>/<key>` keys.
  if (target.extension) {
    const { uri, data } = target.extension;
    if (card && declaredExtensions(card).includes(uri)) {
      const keyed = Object.fromEntries(Object.entries(data ?? {}).map(([key, value]) => [`${uri}/${key}`, value]));
      return finish({ route: 'extension', routing: { extensions: [uri] }, text }, keyed);
    }
    notes.push(`extension ${uri} is not declared on the agent card`);
  }

  // 4. text instruction: the one channel every agent reads.
  return finish({
    route: 'instruction',
    routing: {},
    text: renderInstruction(target.instruction ?? DEFAULT_INSTRUCTION, target.name, text),
  });
}
