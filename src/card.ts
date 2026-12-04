/**
 * Agent Card handling. Endpoint, protocol version and OAuth hints are read
 * from the card rather than hard-coded, and both the v0.3 and v1.0 card
 * shapes are understood.
 */
import { getJson, type FetchFn } from './http.ts';

/** Wire versions this bridge speaks. 1.1 is wire-compatible with 1.0 plus new optional fields and events. */
export type ProtocolVersion = '0.3' | '1.0' | '1.1';

/** v1.x: PascalCase methods, `tenant`, `A2A-Version` and `A2A-Extensions` headers, proto-JSON shapes. */
export const isV1 = (version: ProtocolVersion): boolean => version !== '0.3';

export interface Endpoint {
  url: string;
  version: ProtocolVersion;
  /**
   * v1.0 only: the interface's `tenant`. Clients MUST send it in every request
   * to that interface (spec §8.3.2); it routes to one agent behind a shared endpoint.
   */
  tenant?: string;
  /**
   * `mcp-tools`: the URL is an MCP server whose tools implement the A2A methods,
   * so only message text, contextId and taskId reach the agent (no tenant,
   * extension headers or data parts). Absent: A2A JSON-RPC over HTTP.
   */
  transport?: 'mcp-tools';
}

interface AuthorizationCodeFlow {
  authorizationUrl?: string;
  tokenUrl?: string;
  refreshUrl?: string;
  scopes?: Record<string, string>;
}

interface OAuthFlows {
  authorizationCode?: AuthorizationCodeFlow;
}

/** v0.3 uses `{type: "oauth2", flows}`; v1.0 (proto JSON) uses `{oauth2SecurityScheme: {flows}}`. */
interface SecurityScheme {
  type?: string;
  flows?: OAuthFlows;
  oauth2SecurityScheme?: { flows?: OAuthFlows };
}

/** Loose view of the fields this bridge reads from a v0.3 or v1.0 Agent Card. */
export interface AgentCard {
  name?: string;
  description?: string;
  version?: string;
  // v0.3
  url?: string;
  protocolVersion?: string;
  supportsAuthenticatedExtendedCard?: boolean;
  preferredTransport?: string;
  additionalInterfaces?: Array<{ url?: string; transport?: string }>;
  // v1.0
  supportedInterfaces?: Array<{ url?: string; protocolBinding?: string; protocolVersion?: string; tenant?: string }>;
  // both
  securitySchemes?: Record<string, SecurityScheme>;
  capabilities?: {
    streaming?: boolean;
    /** v1.x: an authenticated caller can fetch a fuller card (GetExtendedAgentCard). */
    extendedAgentCard?: boolean;
    extensions?: Array<{ uri?: string; params?: Record<string, unknown> }>;
  };
  skills?: Array<{
    id?: string;
    name?: string;
    description?: string;
    tags?: string[];
    inputModes?: string[];
    outputModes?: string[];
  }>;
}

export interface CardOAuthHints {
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  registrationEndpoint?: string;
  scopes: string[];
}

export async function fetchAgentCard(url: string, fetchFn: FetchFn = fetch): Promise<AgentCard> {
  const card = cardShape(await getJson<unknown>(url, fetchFn));
  if (!card) throw new Error(`${url} did not return an agent card`);
  return card;
}

type Fields = Record<string, unknown>;
const isObject = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v);
/** `obj` with each listed field kept only when `ok` accepts it. */
function typed(obj: Fields, fields: string[], ok: (v: unknown) => boolean): Fields {
  const out = { ...obj };
  for (const f of fields) if (f in out && !ok(out[f])) delete out[f];
  return out;
}
const isString = (v: unknown): boolean => typeof v === 'string';
const isBoolean = (v: unknown): boolean => typeof v === 'boolean';
const strings = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined);
const objects = (v: unknown, each: (o: Fields) => Fields = (o) => o): Fields[] | undefined =>
  Array.isArray(v) ? v.filter(isObject).map(each) : undefined;

/**
 * An agent card as the bridge reads it: an object whose known fields have the
 * types the bridge expects. Fields of the wrong type are dropped (agents and
 * MCP tools are untrusted, and a malformed field must not break every call).
 * Undefined when `raw` is not an object.
 */
export function cardShape(raw: unknown): AgentCard | undefined {
  if (!isObject(raw)) return undefined;
  const card = typed(raw, ['name', 'description', 'version', 'url', 'protocolVersion', 'preferredTransport'], isString);
  if ('supportsAuthenticatedExtendedCard' in card && !isBoolean(card['supportsAuthenticatedExtendedCard'])) delete card['supportsAuthenticatedExtendedCard'];
  const iface = (o: Fields) => typed(o, ['url', 'transport', 'protocolBinding', 'protocolVersion', 'tenant'], isString);
  for (const key of ['supportedInterfaces', 'additionalInterfaces']) {
    if (key in card) card[key] = objects(card[key], iface) ?? [];
  }
  if ('securitySchemes' in card) {
    card['securitySchemes'] = isObject(card['securitySchemes'])
      ? Object.fromEntries(Object.entries(card['securitySchemes']).filter(([, s]) => isObject(s)))
      : {};
  }
  if ('capabilities' in card) {
    if (!isObject(card['capabilities'])) delete card['capabilities'];
    else {
      const caps = typed(card['capabilities'], ['streaming', 'extendedAgentCard'], isBoolean);
      if ('extensions' in caps) {
        caps['extensions'] = objects(caps['extensions'], (e) => {
          const ext = typed(e, ['uri'], isString);
          if ('params' in ext && !isObject(ext['params'])) delete ext['params'];
          return ext;
        }) ?? [];
      }
      card['capabilities'] = caps;
    }
  }
  if ('skills' in card) {
    card['skills'] = objects(card['skills'], (s) => {
      const skill = typed(s, ['id', 'name', 'description'], isString);
      for (const key of ['tags', 'inputModes', 'outputModes', 'examples']) if (key in skill) skill[key] = strings(skill[key]) ?? [];
      return skill;
    }) ?? [];
  }
  return card as AgentCard;
}

/**
 * Maps a card's protocol version string ("0.3.0", "1.0", "v1", "1.1.0-rc") to
 * a supported wire version. Later 1.x minors are backward compatible, so they
 * are spoken as 1.1, the newest minor this bridge knows.
 */
export function normaliseVersion(raw: string | undefined): ProtocolVersion | undefined {
  const match = raw ? /^v?(\d+)(?:\.(\d+))?/i.exec(raw.trim()) : null;
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2] ?? 0);
  if (major === 0) return '0.3';
  if (major === 1) return minor >= 1 ? '1.1' : '1.0';
  return undefined;
}

const isJsonRpc = (binding: string | undefined): boolean => binding?.toUpperCase() === 'JSONRPC';

/** Picks the JSON-RPC endpoint the card prefers, and the protocol version spoken there. */
export function selectEndpoint(card: AgentCard): Endpoint {
  const endpoint = findEndpoint(card);
  if (!endpoint) throw new Error('Agent card does not advertise a JSON-RPC interface');
  return endpoint;
}

/** Like selectEndpoint, but undefined when the card lists no JSON-RPC interface. */
export function findEndpoint(card: AgentCard): Endpoint | undefined {
  // v1.0: interfaces are listed in order of preference, each with its own version.
  for (const iface of card.supportedInterfaces ?? []) {
    const endpoint = jsonRpcInterface(iface);
    if (endpoint) return endpoint;
  }

  // v0.3: the top-level url speaks `preferredTransport` (JSON-RPC when absent).
  if (!card.url && !card.additionalInterfaces?.length) return undefined;
  const version = card.protocolVersion ? normaliseVersion(card.protocolVersion) : '0.3';
  if (!version) throw new Error(`Unsupported A2A protocol version: ${card.protocolVersion}`);
  if (card.url && isJsonRpc(card.preferredTransport ?? 'JSONRPC')) return { url: card.url, version };
  const alternative = card.additionalInterfaces?.find((i) => i.url && isJsonRpc(i.transport));
  if (alternative?.url) return { url: alternative.url, version };
  return undefined;
}

function jsonRpcInterface(iface: NonNullable<AgentCard['supportedInterfaces']>[number]): Endpoint | undefined {
  if (!iface.url || !isJsonRpc(iface.protocolBinding)) return undefined;
  const version = iface.protocolVersion ? normaliseVersion(iface.protocolVersion) : '1.0';
  if (!version) return undefined;
  // `tenant` is a v1.x concept; v0.3 interfaces have no such request field.
  return { url: iface.url, version, ...(isV1(version) && iface.tenant ? { tenant: iface.tenant } : {}) };
}

/** The JSON-RPC v1.x interface a card advertises for `tenant`, if any. */
export function tenantEndpoint(card: AgentCard, tenant: string): Endpoint | undefined {
  for (const iface of card.supportedInterfaces ?? []) {
    const endpoint = jsonRpcInterface(iface);
    if (endpoint?.tenant === tenant) return endpoint;
  }
  return undefined;
}

/** Whether a card says an authenticated, extended card is available. */
export const advertisesExtendedCard = (card: AgentCard): boolean =>
  card.capabilities?.extendedAgentCard === true || card.supportsAuthenticatedExtendedCard === true;

/**
 * The card to work with once the extended card is known: its skills,
 * capabilities and description, but the public card's (or profile's)
 * interfaces and security schemes, so credentials stay bound to the endpoint
 * they were signed in for.
 */
export function mergeCards(publicCard: AgentCard, extended: AgentCard | undefined): AgentCard {
  if (!extended) return publicCard;
  return {
    ...publicCard,
    ...(extended.name ? { name: extended.name } : {}),
    ...(extended.description ? { description: extended.description } : {}),
    ...(extended.skills ? { skills: extended.skills } : {}),
    ...(extended.capabilities ? { capabilities: { ...publicCard.capabilities, ...extended.capabilities } } : {}),
  };
}

/** URIs of the extensions a card declares in `capabilities.extensions`. */
export function declaredExtensions(card: AgentCard): string[] {
  return (card.capabilities?.extensions ?? []).map((e) => e.uri).filter((u): u is string => typeof u === 'string' && u !== '');
}

/** OAuth details the card itself advertises; used as a fallback when RFC 9728/8414 discovery fails. */
export function oauthHints(card: AgentCard): CardOAuthHints {
  const flow = Object.values(card.securitySchemes ?? {})
    .map((s) => (s.type === 'oauth2' ? s.flows : s.oauth2SecurityScheme?.flows)?.authorizationCode)
    .find((f) => f !== undefined);

  // A generic hint: a card extension may name a client registration (DCR) endpoint in a
  // `target_url` param (Atlassian's cards do); only a URL ending in /register counts.
  const registration = card.capabilities?.extensions
    ?.map((e) => e.params?.['target_url'])
    .find((u): u is string => typeof u === 'string' && /\/register\b/.test(u));

  return {
    authorizationEndpoint: flow?.authorizationUrl,
    tokenEndpoint: flow?.tokenUrl,
    registrationEndpoint: registration,
    scopes: Object.keys(flow?.scopes ?? {}),
  };
}
