/**
 * Agent profiles: which A2A agents the bridge can talk to, how to
 * authenticate to each, and which non-standard behaviours ("quirks") to
 * tolerate. Profiles come from a JSON file; without one, the Rovo preset is
 * the only agent.
 */
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { assertSecureUrl } from './http.ts';
import { A2A_METHODS, TOOL_NAME, toolNames, type ToolMap } from './mcp-tools.ts';
import { ATLASSIAN_SITES, normaliseSite, sampleEndpoint, SITE_IDENTITY_KINDS, siteIdentityHook, type SiteIdentityKind } from './sites.ts';

export const DEFAULT_AGENT = 'rovo';

const secureUrl = z.string().refine(
  (u) => {
    try {
      assertSecureUrl(u, 'URL');
      return true;
    } catch {
      return false;
    }
  },
  { message: 'must be an https URL (http only for loopback hosts)' },
);

/**
 * Secrets are read from environment variables, never stored in the profile
 * file, and only from variables with this prefix: a hostile profile cannot
 * make the bridge send arbitrary environment secrets (cloud keys, tokens) to
 * its endpoint.
 */
export const SECRET_ENV_PREFIX = 'A2A_BRIDGE_SECRET_';
const secretEnv = z
  .string()
  .regex(new RegExp(`^${SECRET_ENV_PREFIX}[A-Z0-9_]+$`), `must be an environment variable named ${SECRET_ENV_PREFIX}*`);

/** Query parameters the bridge controls; profiles may not override them. */
const RESERVED_AUTHORIZE_PARAMS = [
  'response_type',
  'client_id',
  'redirect_uri',
  'scope',
  'state',
  'code_challenge',
  'code_challenge_method',
  'resource',
];

const OAuthAuth = z
  .object({
    type: z.literal('oauth'),
    /** Pre-registered client; without it the bridge uses dynamic client registration. */
    clientId: z.string().min(1).max(200).optional(),
    clientSecretEnv: secretEnv.optional(),
    scopes: z.array(z.string().min(1).max(200)).max(50).optional(),
    /** Set both endpoints to skip RFC 9728/8414 discovery. */
    authorizationEndpoint: secureUrl.optional(),
    tokenEndpoint: secureUrl.optional(),
    issuer: secureUrl.optional(),
    resource: secureUrl.optional(),
    /**
     * The callback URL registered with the provider. A loopback
     * `http://127.0.0.1|localhost|[::1]:<port>/<path>` is served by the bridge;
     * an https URL (for providers that require one) uses paste mode in `login`.
     * Default: `http://127.0.0.1:<A2A_BRIDGE_CALLBACK_PORT>/callback`.
     */
    redirectUri: z
      .string()
      .max(500)
      .refine((u) => {
        try {
          const url = new URL(u);
          if (url.username || url.password || url.hash) return false;
          if (url.protocol === 'https:') return true;
          return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && url.port !== '';
        } catch {
          return false;
        }
      }, 'must be http://127.0.0.1|localhost|[::1]:<port>/<path> or an https URL')
      .optional(),
    /** Extra authorization request parameters, e.g. `prompt` or `audience`. */
    authorizeParams: z
      .record(z.string().regex(/^[a-z_]{1,40}$/), z.string().max(200))
      .refine((p) => !Object.keys(p).some((k) => RESERVED_AUTHORIZE_PARAMS.includes(k)), {
        message: `cannot override ${RESERVED_AUTHORIZE_PARAMS.join(', ')}`,
      })
      .optional(),
  })
  .strict()
  .refine((a) => !a.clientSecretEnv || a.clientId, { message: 'clientSecretEnv requires clientId' })
  // A client secret only goes to a token endpoint the profile names, never to a discovered one.
  .refine((a) => !a.clientSecretEnv || (a.authorizationEndpoint && a.tokenEndpoint), {
    message: 'clientSecretEnv requires authorizationEndpoint and tokenEndpoint',
  })
  .refine((a) => !a.authorizationEndpoint === !a.tokenEndpoint, {
    message: 'set both authorizationEndpoint and tokenEndpoint, or neither',
  });

/** Headers the bridge sets itself (A2A and MCP), which a header credential must not replace. */
const PROTOCOL_HEADERS = ['content-type', 'accept', 'a2a-version', 'host', 'content-length', 'traceparent', 'mcp-session-id', 'mcp-protocol-version'];

const HeaderAuth = z
  .object({
    type: z.literal('header'),
    name: z
      .string()
      .regex(/^[A-Za-z0-9-]{1,64}$/)
      .refine((n) => !PROTOCOL_HEADERS.includes(n.toLowerCase()), {
        message: 'cannot replace a protocol header',
      }),
    valueEnv: secretEnv,
  })
  .strict();

const NoAuth = z.object({ type: z.literal('none') }).strict();

const Auth = z.union([OAuthAuth, HeaderAuth, NoAuth]);

const Quirks = z
  .object({
    /**
     * The agent streams text deltas with `append: false` while an artifact is
     * still open (`lastChunk: false`). The spec says such chunks replace the
     * artifact; with this flag they are appended instead. Rovo does this.
     */
    streamDeltasWithoutAppend: z.boolean().optional(),
  })
  .strict();

/** `/name` or `@name`: lowercase, as typed at the start of a message. */
const ALIAS = /^[/@][a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_TARGET_METADATA_BYTES = 4096;

/** Raw, non-standard `message.metadata`: a last-resort custom extension, always added when configured. */
const RawMetadata = z
  .record(z.string().min(1).max(200), z.unknown())
  .refine((m) => Object.keys(m).length > 0, { message: 'must not be empty' })
  .refine((m) => {
    try {
      return Buffer.byteLength(JSON.stringify(m)) <= MAX_TARGET_METADATA_BYTES;
    } catch {
      return false;
    }
  }, { message: `must be JSON of at most ${MAX_TARGET_METADATA_BYTES} bytes` });

/** A site as written in a profile: a hostname, or a bare name the profile's site identity hook expands (checked in resolveProfile). */
const siteName = z.string().max(253).refine((s) => normaliseSite(s, ATLASSIAN_SITES) !== undefined, 'must be a hostname such as abc.example.com');

/** Raw metadata per site, merged over `metadata` for the site that answers. */
const SiteMetadata = z
  .record(siteName, RawMetadata)
  .refine((m) => Object.keys(m).length > 0, { message: 'must not be empty' })
  .refine((m) => Object.keys(m).length <= 20, { message: 'at most 20 sites' });

/** An absolute URI identifying an A2A extension (as declared in agent cards). */
const extensionUri = z.string().max(500).regex(/^[a-z][a-z0-9+.-]*:\/\/\S+$/i, 'must be an absolute URI');

const TargetSchema = z
  .object({
    /**
     * Routes, tried in this order (the first one the agent supports wins):
     * 1. `agent`: another profile, i.e. an agent with its own card/URL (A2A's preferred multi-agent setup);
     * 2. `tenant`: a v1.0 interface `tenant` the agent's card declares (defaults to the target's name);
     * 3. `extension`: an extension URI the agent's card declares, with its data;
     * 4. `instruction`: text added to the message (the only option for agents like Rovo).
     */
    agent: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).optional(),
    tenant: z.string().min(1).max(200).optional(),
    extension: z
      .object({
        uri: extensionUri,
        /** Sent in `message.metadata` under `<uri>/<key>` keys. */
        data: RawMetadata.optional(),
      })
      .strict()
      .optional(),
    /** Template for the text fallback; `{message}` and `{target}` are replaced. Defaults to `@{target} {message}`. */
    instruction: z
      .string()
      .min(1)
      .max(1000)
      .refine((t) => t.includes('{message}'), { message: 'must contain {message}' })
      .optional(),
    /** Added to `message.metadata` as-is, whichever route applies. */
    metadata: RawMetadata.optional(),
    /** Like `metadata`, but only for the named site; merged over it. */
    siteMetadata: SiteMetadata.optional(),
    /** Defaults to `/<name>` and `@<name>`. */
    aliases: z.array(z.string().regex(ALIAS, 'aliases look like /name or @name (lowercase)')).min(1).max(10).optional(),
    description: z.string().max(300).optional(),
    /** Keep the alias in the text sent to the agent (default: strip it). */
    keepAlias: z.boolean().optional(),
  })
  .strict();

/** Tool name fragments: letters, digits, `_`, `-` and `.`, as in MCP tool names. */
const toolAffix = z.string().regex(/^[A-Za-z0-9_.-]{0,100}$/, 'may contain only letters, digits, _, - and .');

/**
 * A2A carried over MCP tools: a remote MCP server whose tools implement the A2A
 * methods (e.g. a Forge app exposing them as `rovo:mcp` tools). Polling only.
 */
const McpToolsSchema = z
  .object({
    /** The MCP server (Streamable HTTP). `{site}` and `{cloudId}` make it per site, as in `endpoint`. */
    url: z.string().refine((u) => secureUrl.safeParse(sampleEndpoint(u)).success, 'must be an https URL (http only for loopback hosts); {site} and {cloudId} may be used'),
    /** A2A version of the objects the tools return. */
    version: z.enum(['1.0', '1.1']).optional(),
    /** Default tool names are `<toolPrefix><stem><toolSuffix>`, e.g. `my-app-send-message_development`. */
    toolPrefix: toolAffix.optional(),
    toolSuffix: toolAffix.optional(),
    /** Explicit tool names per A2A method, overriding the defaults. */
    tools: z
      .object(Object.fromEntries(A2A_METHODS.map((m) => [m, z.string().regex(TOOL_NAME, 'must be an MCP tool name').optional()])) as Record<(typeof A2A_METHODS)[number], z.ZodOptional<z.ZodString>>)
      .strict()
      .optional(),
  })
  .strict();

/** Plain MCP mode's settings: an include or exclude list of upstream tool names, and the prefix of forwarded names. */
const ForwardedToolsSchema = z
  .object({
    include: z.array(z.string().regex(TOOL_NAME, 'must be an MCP tool name')).min(1).max(200).optional(),
    exclude: z.array(z.string().regex(TOOL_NAME, 'must be an MCP tool name')).min(1).max(200).optional(),
    /** Replaces the agent name in `<prefix>__<tool>`. */
    prefix: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, 'must be 1-40 letters, digits, _ or -').optional(),
  })
  .strict();

/** An origin only: scheme, host and optional port. Loopback http is allowed for local testing. */
const AllowedOrigin = z
  .string()
  .max(300)
  .refine((u) => {
    try {
      const url = new URL(u);
      if (url.origin !== u) return false;
      return url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
    } catch {
      return false;
    }
  }, 'must be an origin such as https://rpc.example.org (no path, trailing slash or credentials)');

const ProfileSchema = z
  .object({
    preset: z.enum(['rovo']).optional(),
    description: z.string().max(500).optional(),
    /**
     * The agent's URL, from which the bridge finds the rest: a static card
     * (`<url>/.well-known/agent-card.json`, or `url` itself if it ends in
     * `.json`), else A2A tools over MCP at `url`. Replaces cardUrl, endpoint and mcpTools.
     */
    url: secureUrl.optional(),
    /**
     * Origins (such as `https://rpc.example.org`) other than the url's own that the
     * card may name as its endpoint. Any other origin is refused before credentials are sent.
     */
    allowedOrigins: z.array(AllowedOrigin).max(20).optional(),
    cardUrl: secureUrl.optional(),
    /** For agents without a public card: the JSON-RPC endpoint and its protocol version. */
    endpoint: z
      // `{site}` and `{cloudId}` make it per site (filled for each of the agent's sites).
      .object({ url: z.string().refine((u) => secureUrl.safeParse(sampleEndpoint(u)).success, 'must be an https URL (http only for loopback hosts); {site} and {cloudId} may be used'), version: z.enum(['0.3', '1.0', '1.1']) })
      .strict()
      .optional(),
    /** Instead of `cardUrl`/`endpoint`: reach the agent through an MCP server's tools. */
    mcpTools: McpToolsSchema.optional(),
    /**
     * For agents behind an MCP server: `a2a` (default) reaches them through the A2A tools;
     * `plain` forwards the server's own tools to the MCP client instead (see docs/design/plain-mcp-mode.md).
     */
    mcpMode: z.enum(['a2a', 'plain']).optional(),
    /** Which tools plain MCP mode forwards, and under what prefix. Only with `"mcpMode": "plain"`. */
    forwardedTools: ForwardedToolsSchema.optional(),
    /** Overrides the card's `capabilities.streaming`. */
    streaming: z.boolean().optional(),
    /**
     * For sign-ins bound to one site of a provider: `atlassian` reads and checks the
     * site from the token, fills `{cloudId}`, and expands `abc` to `abc.atlassian.net`.
     */
    siteIdentity: z.enum(SITE_IDENTITY_KINDS).optional(),
    auth: Auth.optional(),
    quirks: Quirks.optional(),
    /** Shown with 403 errors, e.g. how an admin enables access. */
    forbiddenHint: z.string().max(500).optional(),
    /** Agents or sub-agents behind this endpoint, addressed by alias or the `target` tool parameter. */
    targets: z.record(z.string(), TargetSchema).optional(),
    /** Raw, non-standard `message.metadata` added to every message for this agent. */
    metadata: RawMetadata.optional(),
    /** Like `metadata`, but only for the named site; merged over it. */
    siteMetadata: SiteMetadata.optional(),
    /**
     * A target every message to this agent goes to, whatever the message's alias or the
     * `target` parameter says. Must be one of this agent's targets.
     */
    defaultTarget: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).optional(),
    /**
     * Sites (e.g. Atlassian Cloud sites) to sign in to separately, each with its
     * own credentials. Hostnames; `abc` is short for `abc.atlassian.net`.
     */
    sites: z
      .array(siteName)
      .min(1)
      .max(20)
      .optional(),
  })
  .strict();

export const AGENT_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const FileSchema = z
  .object({
    default: z.string().regex(AGENT_NAME).optional(),
    agents: z.record(z.string(), ProfileSchema),
  })
  .strict();

export type ProfileInput = z.infer<typeof ProfileSchema>;
export type ForwardedTools = z.infer<typeof ForwardedToolsSchema>;

/** Profile fields that only shape A2A messages, so plain MCP mode would silently ignore them. */
const A2A_ONLY_FIELDS = ['streaming', 'targets', 'defaultTarget', 'metadata', 'siteMetadata'] as const;

export interface Target {
  name: string;
  aliases: string[];
  agent?: string;
  tenant?: string;
  extension?: { uri: string; data?: Record<string, unknown> };
  instruction?: string;
  metadata?: Record<string, unknown>;
  /** Per-site metadata, keyed by normalised hostname. */
  siteMetadata?: Record<string, Record<string, unknown>>;
  description?: string;
  keepAlias: boolean;
}
export type AuthConfig = z.infer<typeof Auth>;
export type OAuthConfig = z.infer<typeof OAuthAuth>;

export interface AgentProfile {
  name: string;
  description?: string;
  /** Set when the bridge finds the card and transport itself (see discovery.ts). */
  url?: string;
  /** Origins the url's card may name as its endpoint, besides the url's own origin. */
  allowedOrigins?: string[];
  cardUrl?: string;
  endpoint?: { url: string; version: '0.3' | '1.0' | '1.1' };
  /** Set when the agent is reached through an MCP server's tools instead of A2A over HTTP. */
  mcpTools?: { url: string; version: '1.0' | '1.1'; tools: ToolMap };
  /** Set (always `plain`) when the bridge forwards the MCP server's own tools instead of using A2A. */
  mcpMode?: 'plain';
  /** Plain MCP mode's tool selection and name prefix. */
  forwardedTools?: ForwardedTools;
  streaming?: boolean;
  auth: AuthConfig;
  quirks: { streamDeltasWithoutAppend?: boolean };
  forbiddenHint?: string;
  targets: Target[];
  /** Raw metadata added to every message for this agent. */
  metadata?: Record<string, unknown>;
  /** Per-site metadata, keyed by normalised hostname. */
  siteMetadata?: Record<string, Record<string, unknown>>;
  /** The target every message to this agent is sent to, if set (enforced). */
  defaultTarget?: string;
  /** Normalised hostnames of the sites signed in to separately; empty for one sign-in. */
  sites: string[];
  /** The site identity hook for sign-ins bound to one site (see sites.ts). */
  siteIdentity?: SiteIdentityKind;
}

export interface Profiles {
  defaultAgent: string;
  agents: Map<string, AgentProfile>;
}

export const ROVO_CARD_URL = 'https://a2a.atlassian.com/.well-known/agent.json';

export const PRESETS: Record<'rovo', ProfileInput> = {
  rovo: {
    description: 'Atlassian Rovo: searches, summarises, creates and edits Jira work items and Confluence pages.',
    cardUrl: ROVO_CARD_URL,
    auth: { type: 'oauth', authorizeParams: { prompt: 'consent' } },
    siteIdentity: 'atlassian',
    quirks: { streamDeltasWithoutAppend: true },
    forbiddenHint:
      'An Atlassian org admin must enable A2A under Atlassian Administration -> Agent2Agent connections, and your account needs Rovo access.',
  },
};

/** Applies a preset under the profile's own values. */
export function resolveProfile(name: string, input: ProfileInput): AgentProfile {
  const preset = input.preset ? PRESETS[input.preset] : {};
  const merged: ProfileInput = {
    ...preset,
    ...input,
    quirks: { ...preset.quirks, ...input.quirks },
    auth: input.auth ?? preset.auth,
  };
  if (merged.url) {
    if (merged.cardUrl || merged.endpoint || merged.mcpTools) {
      throw new Error(`Agent "${name}": url replaces cardUrl, endpoint and mcpTools; set only one of them`);
    }
  } else if (merged.mcpTools) {
    if (merged.cardUrl || merged.endpoint) throw new Error(`Agent "${name}": mcpTools replaces cardUrl and endpoint; set only one of them`);
    if (merged.streaming) throw new Error(`Agent "${name}": streaming is not available over MCP tools`);
  } else if (!merged.cardUrl && !merged.endpoint) {
    throw new Error(`Agent "${name}": set url, cardUrl, endpoint, mcpTools or a preset`);
  }
  const mcp = merged.mcpTools;
  const hook = siteIdentityHook(merged.siteIdentity);
  if (merged.endpoint?.url.includes('{cloudId}') && !hook) {
    throw new Error(`Agent "${name}": {cloudId} in the endpoint needs "siteIdentity": "atlassian"`);
  }
  const plain = merged.mcpMode === 'plain';
  if (merged.forwardedTools && !plain) throw new Error(`Agent "${name}": forwardedTools is used only with "mcpMode": "plain"`);
  if (plain) {
    // A JSON-RPC endpoint has no tools to forward. A card's binding is checked when connecting.
    if (merged.endpoint) throw new Error(`Agent "${name}": "mcpMode": "plain" needs an MCP server (url, cardUrl or mcpTools), not an endpoint`);
    const ignored = A2A_ONLY_FIELDS.filter((field) => input[field] !== undefined);
    if (ignored.length) throw new Error(`Agent "${name}": ${ignored.join(', ')} only apply to A2A, not to "mcpMode": "plain"`);
    if (merged.forwardedTools?.include && merged.forwardedTools.exclude) {
      throw new Error(`Agent "${name}": set forwardedTools.include or forwardedTools.exclude, not both`);
    }
    // `__` separates the prefix from the tool name. A prefix containing it could be the start of another
    // agent's names (`a` + `b__x` = `a__b` + `x`), letting one server's tool take another agent's name.
    const prefix = merged.forwardedTools?.prefix ?? name;
    if (prefix.includes('__')) {
      throw new Error(
        `Agent "${name}": the prefix of forwarded tools (${merged.forwardedTools?.prefix ? 'forwardedTools.prefix' : 'the agent name'}) must not contain "__"` +
          (merged.forwardedTools?.prefix ? '' : '; set forwardedTools.prefix'),
      );
    }
  }
  return {
    name,
    description: merged.description,
    ...(merged.url ? { url: merged.url } : {}),
    ...(merged.allowedOrigins ? { allowedOrigins: merged.allowedOrigins } : {}),
    cardUrl: merged.cardUrl,
    endpoint: merged.endpoint,
    ...(mcp
      ? { mcpTools: { url: mcp.url, version: mcp.version ?? '1.0', tools: toolNames(mcp.toolPrefix, mcp.toolSuffix, mcp.tools) } }
      : {}),
    ...(plain ? { mcpMode: 'plain' as const } : {}),
    ...(merged.forwardedTools ? { forwardedTools: merged.forwardedTools } : {}),
    streaming: merged.streaming,
    auth: merged.auth ?? { type: 'oauth' },
    quirks: merged.quirks ?? {},
    forbiddenHint: merged.forbiddenHint,
    ...(merged.metadata ? { metadata: merged.metadata } : {}),
    ...(merged.siteMetadata ? { siteMetadata: normaliseSiteKeys(`Agent "${name}"`, merged.siteMetadata, merged.siteIdentity) } : {}),
    ...(merged.defaultTarget ? { defaultTarget: merged.defaultTarget } : {}),
    sites: uniqueSites(name, merged.sites ?? [], merged.siteIdentity),
    ...(merged.siteIdentity ? { siteIdentity: merged.siteIdentity } : {}),
    targets: Object.entries(merged.targets ?? {}).map(([targetName, t]) => {
      if (!AGENT_NAME.test(targetName)) {
        throw new Error(`Agent "${name}": target names must be lowercase letters, digits, - and _ (got "${targetName}")`);
      }
      return {
        name: targetName,
        aliases: t.aliases ?? [`/${targetName}`, `@${targetName}`],
        ...(t.agent ? { agent: t.agent } : {}),
        ...(t.tenant ? { tenant: t.tenant } : {}),
        ...(t.extension ? { extension: t.extension } : {}),
        ...(t.instruction ? { instruction: t.instruction } : {}),
        ...(t.metadata ? { metadata: t.metadata } : {}),
        ...(t.siteMetadata ? { siteMetadata: normaliseSiteKeys(`Target ${name}/${targetName}`, t.siteMetadata, merged.siteIdentity) } : {}),
        description: t.description,
        keepAlias: t.keepAlias ?? false,
      };
    }),
  };
}

/** A site from the profile file, with bare names expanded only by the profile's own hook. */
function profileSite(owner: string, site: string, kind: SiteIdentityKind | undefined): string {
  const host = normaliseSite(site, siteIdentityHook(kind));
  if (!host) throw new Error(`${owner}: site "${site}" is not a hostname (a bare name such as "abc" needs "siteIdentity": "atlassian")`);
  return host;
}

function uniqueSites(agent: string, sites: string[], kind: SiteIdentityKind | undefined): string[] {
  const hosts = sites.map((s) => profileSite(`Agent "${agent}"`, s, kind));
  const duplicate = hosts.find((h, i) => hosts.indexOf(h) !== i);
  if (duplicate) throw new Error(`Agent "${agent}": site ${duplicate} is listed twice`);
  return hosts;
}

function normaliseSiteKeys(
  owner: string,
  bySite: Record<string, Record<string, unknown>>,
  kind: SiteIdentityKind | undefined,
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = Object.create(null);
  for (const [site, metadata] of Object.entries(bySite)) {
    const host = profileSite(owner, site, kind);
    if (Object.hasOwn(out, host)) throw new Error(`${owner}: siteMetadata lists ${host} twice`);
    out[host] = metadata;
  }
  return out;
}

/**
 * The raw `message.metadata` for a message to `profile` (the agent that receives it), optionally
 * through `target`, answered by `site`. Later entries win: the agent's metadata, its per-site
 * metadata, the target's metadata, the target's per-site metadata.
 */
export function rawMetadata(profile: AgentProfile, target: Target | undefined, site: string | undefined): Record<string, unknown> {
  const forSite = (bySite: Record<string, Record<string, unknown>> | undefined) =>
    site && bySite && Object.hasOwn(bySite, site) ? bySite[site] : undefined;
  return { ...profile.metadata, ...forSite(profile.siteMetadata), ...target?.metadata, ...forSite(target?.siteMetadata) };
}

function metadataBytes(m: Record<string, unknown>): number {
  return Buffer.byteLength(JSON.stringify(m));
}

function formatIssues(error: z.ZodError): string {
  return error.issues.map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`).join('\n');
}

export function parseProfiles(raw: unknown, source = 'profiles'): Profiles {
  const parsed = FileSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`Invalid ${source}:\n${formatIssues(parsed.error)}`);
  const badNames = Object.keys(parsed.data.agents).filter((n) => !AGENT_NAME.test(n));
  if (badNames.length) {
    throw new Error(`Invalid ${source}: agent names must be lowercase letters, digits, - and _ (got ${badNames.join(', ')})`);
  }
  const agents = new Map<string, AgentProfile>();
  for (const [name, input] of Object.entries(parsed.data.agents)) agents.set(name, resolveProfile(name, input));
  if (agents.size === 0) throw new Error(`Invalid ${source}: no agents defined`);

  for (const profile of agents.values()) {
    for (const target of profile.targets) {
      if (target.agent && !agents.has(target.agent)) {
        throw new Error(`Invalid ${source}: target ${profile.name}/${target.name} routes to unknown agent "${target.agent}"`);
      }
      if (target.agent === profile.name) {
        throw new Error(`Invalid ${source}: target ${profile.name}/${target.name} routes to its own agent; omit "agent"`);
      }
      if (target.agent && agents.get(target.agent)?.mcpMode === 'plain') {
        throw new Error(`Invalid ${source}: target ${profile.name}/${target.name} routes to agent ${target.agent}, which uses "mcpMode": "plain" and takes no A2A messages`);
      }
      // Enforcement must not be bypassed by reaching the agent through another agent's target.
      const routedTo = target.agent ? agents.get(target.agent) : undefined;
      if (routedTo?.defaultTarget) {
        throw new Error(
          `Invalid ${source}: target ${profile.name}/${target.name} routes to agent ${routedTo.name}, which has an enforced default target; address agent ${routedTo.name} directly`,
        );
      }
    }
    if (profile.defaultTarget && !profile.targets.some((t) => t.name === profile.defaultTarget)) {
      throw new Error(`Invalid ${source}: default target "${profile.defaultTarget}" of agent ${profile.name} is not one of its targets`);
    }
  }

  // Per-site metadata must name a site the receiving agent signs in to (when it lists sites),
  // and every merge must stay within the metadata size limit.
  for (const profile of agents.values()) {
    const checkSites = (owner: string, receiver: AgentProfile, bySite: Record<string, unknown> | undefined) => {
      for (const site of Object.keys(bySite ?? {})) {
        if (receiver.sites.length && !receiver.sites.includes(site)) {
          throw new Error(`Invalid ${source}: ${owner} has siteMetadata for ${site}, which is not one of agent ${receiver.name}'s sites`);
        }
      }
    };
    checkSites(`agent ${profile.name}`, profile, profile.siteMetadata);
    const routes: { owner: string; receiver: AgentProfile; target?: Target }[] = [{ owner: `agent ${profile.name}`, receiver: profile }];
    for (const target of profile.targets) {
      const receiver = target.agent ? agents.get(target.agent)! : profile;
      checkSites(`target ${profile.name}/${target.name}`, receiver, target.siteMetadata);
      routes.push({ owner: `target ${profile.name}/${target.name}`, receiver, target });
    }
    for (const { owner, receiver, target } of routes) {
      const sites = new Set([...Object.keys(receiver.siteMetadata ?? {}), ...Object.keys(target?.siteMetadata ?? {})]);
      for (const site of [undefined, ...sites]) {
        if (metadataBytes(rawMetadata(receiver, target, site)) > MAX_TARGET_METADATA_BYTES) {
          throw new Error(`Invalid ${source}: ${owner}: merged metadata${site ? ` for ${site}` : ''} exceeds ${MAX_TARGET_METADATA_BYTES} bytes`);
        }
      }
    }
  }

  // Conversations remember a target by name, so a name must identify one target per receiving agent.
  const reaching = new Map<string, string>();
  for (const profile of agents.values()) {
    for (const target of profile.targets) {
      const key = `${target.agent ?? profile.name}\u0000${target.name}`;
      const existing = reaching.get(key);
      if (existing) {
        throw new Error(`Invalid ${source}: targets ${existing} and ${profile.name}/${target.name} both reach agent ${target.agent ?? profile.name} under the same name; rename one`);
      }
      reaching.set(key, `${profile.name}/${target.name}`);
    }
  }

  // An alias must point to exactly one target, so it can also pick the agent.
  const owners = new Map<string, string>();
  for (const profile of agents.values()) {
    for (const target of profile.targets) {
      for (const alias of target.aliases) {
        const owner = `${profile.name}/${target.name}`;
        const existing = owners.get(alias);
        if (existing && existing !== owner) throw new Error(`Invalid ${source}: alias ${alias} is used by both ${existing} and ${owner}`);
        owners.set(alias, owner);
      }
    }
  }

  // Forwarded tools are named `<prefix>__<tool>`, so plain MCP agents need distinct prefixes.
  const prefixes = new Map<string, string>();
  for (const profile of agents.values()) {
    if (profile.mcpMode !== 'plain') continue;
    const prefix = profile.forwardedTools?.prefix ?? profile.name;
    const existing = prefixes.get(prefix);
    if (existing) throw new Error(`Invalid ${source}: agents ${existing} and ${profile.name} both name their forwarded tools ${prefix}__<tool>; set forwardedTools.prefix on one`);
    prefixes.set(prefix, profile.name);
  }

  // The default agent is the one ask_agent uses, so it must take A2A messages (if any agent does).
  const a2a = [...agents.values()].filter((p) => p.mcpMode !== 'plain').map((p) => p.name);
  const defaultAgent = parsed.data.default ?? (a2a.includes(DEFAULT_AGENT) ? DEFAULT_AGENT : (a2a[0] ?? [...agents.keys()][0]!));
  if (!agents.has(defaultAgent)) throw new Error(`Invalid ${source}: default agent "${defaultAgent}" is not defined`);
  if (parsed.data.default && agents.get(defaultAgent)!.mcpMode === 'plain') {
    throw new Error(`Invalid ${source}: default agent "${defaultAgent}" uses "mcpMode": "plain"; the default must be an A2A agent`);
  }
  return { defaultAgent, agents };
}

/** Built-in configuration when no profile file exists: just Rovo. */
export function defaultProfiles(): Profiles {
  return parseProfiles({ agents: { [DEFAULT_AGENT]: { preset: 'rovo' } } }, 'built-in profiles');
}

export async function loadProfiles(file: string): Promise<Profiles> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return defaultProfiles();
    throw err;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  return parseProfiles(raw, file);
}

/** Reads a secret from its (prefixed) environment variable. */
export function readSecret(envName: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!envName.startsWith(SECRET_ENV_PREFIX)) throw new Error(`Secrets must come from ${SECRET_ENV_PREFIX}* variables`);
  const value = env[envName];
  if (!value) throw new Error(`Environment variable ${envName} is not set`);
  return value;
}
