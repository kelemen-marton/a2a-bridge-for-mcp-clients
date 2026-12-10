/**
 * Agent profiles: which A2A agents the bridge can talk to, how to
 * authenticate to each, and which non-standard behaviours ("quirks") to
 * tolerate. Profiles come from a JSON file; without one, the Rovo preset is
 * the only agent.
 */
import { open, readFile, realpath, stat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { assertSecureUrl } from './http.ts';
import { A2A_METHODS, TOOL_NAME, toolNames, type ToolMap } from './mcp-tools.ts';
import { MAX_PLAIN_TOOLS } from './answers.ts';
import { InstanceSchema, LOCAL_ONLY_TOOL_FIELDS, LocalServerFields, localServer, localServersRefused, namedInstances, REMOTE_ONLY_TOOL_FIELDS, type LocalInstance, type LocalRun, type LocalServer, type OwnershipDeps } from './local.ts';
import { ATLASSIAN_SITES, isEndpointTemplate, matchSite, normaliseSite, sampleEndpoint, SITE_IDENTITY_KINDS, siteIdentityHook, type SiteIdentityKind } from './sites.ts';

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
export const SECRET_ENV_PREFIX = 'PTC_SECRET_';
/** The secret prefix before the rename, still accepted so existing profiles keep working. */
export const LEGACY_SECRET_ENV_PREFIX = 'A2A_BRIDGE_SECRET_';
const isSecretEnv = (name: string): boolean => name.startsWith(SECRET_ENV_PREFIX) || name.startsWith(LEGACY_SECRET_ENV_PREFIX);
const secretEnv = z
  .string()
  .regex(/^(?:PTC_SECRET_|A2A_BRIDGE_SECRET_)[A-Z0-9_]+$/, `must be an environment variable named ${SECRET_ENV_PREFIX}* (or ${LEGACY_SECRET_ENV_PREFIX}*)`);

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
     * Default: `http://127.0.0.1:<PTC_CALLBACK_PORT>/callback`.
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
    /**
     * The MCP server (Streamable HTTP). `{site}` and `{cloudId}` make it per site, as in `endpoint`.
     * A local server (plain MCP mode only) sets `command` instead (see docs/design/local-stdio-servers.md).
     */
    url: z
      .string()
      .refine((u) => secureUrl.safeParse(sampleEndpoint(u)).success, 'must be an https URL (http only for loopback hosts); {site} and {cloudId} may be used')
      .optional(),
    ...LocalServerFields,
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
    /** Tools forwarded at most, instead of the default (and without asking the user for more). */
    max: z.number().int().min(1).max(MAX_PLAIN_TOOLS).optional(),
  })
  .strict();

/** A named site's label: what the model passes and the user chooses from. Never a URL. */
export const SITE_LABEL = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** Aliases and tags: compared case-insensitively. */
const FACET = /^[a-z0-9][a-z0-9 -]{0,31}$/i;
const facet = z.string().regex(FACET, 'must be 1-32 letters, digits, spaces and -, starting with a letter or digit');
export const MAX_SITES = 20;

/** Text shown to the model and the user on one line: no line breaks, control or invisible format characters. */
const oneLineText = (max: number) =>
  z
    .string()
    .max(max)
    .refine((s) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s), 'must be one line of text, without control or invisible characters');

/** A named site (see docs/design/multi-site-mcp-router.md): its own MCP server and facets for routing. */
const NamedSiteSchema = z
  .object({
    /** The site's MCP server; replaces the agent's for this site. */
    url: secureUrl.optional(),
    description: oneLineText(200).optional(),
    aliases: z.array(facet).max(10).optional(),
    tags: z.array(facet).max(20).optional(),
    /** Overrides the agent's auth for this site. */
    auth: Auth.optional(),
  })
  .strict();

/** Which tools may run on several sites at once (plain MCP mode). */
/** A MIME type as `type/subtype`, lowercase, without parameters. */
const MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;
const ForwardedContentSchema = z
  .object({
    /** Image, audio and file types forwarded in results besides the built-in allowlist. */
    mimeTypes: z
      .array(
        z
          .string()
          .regex(MIME_TYPE, 'must be a lowercase MIME type such as image/avif')
          .refine((t) => t !== 'text/html' && t !== 'image/svg+xml', 'text/html and image/svg+xml can carry script and are never forwarded'),
      )
      .min(1)
      .max(50),
  })
  .strict();

const RelaySchema = z
  .object({
    /** Pass the sites' sampling requests (asking the client's model) on to the client. */
    sampling: z.boolean().optional(),
    /** Forward the sites' resources and resource templates (with completions for templates). */
    resources: z.boolean().optional(),
    /** Forward the sites' prompts (with completions for their arguments). */
    prompts: z.boolean().optional(),
    /**
     * Where the tools' MCP Apps views go (a prototype): `"if-declared"` (the default) to clients that
     * declare they render them, `"always"` also to clients that don't say unless they are terminal clients
     * (`terminalClients`), `"never"` nowhere. Unset or `"if-declared"`, the user is asked once after
     * signing in whether to make it `"always"`.
     */
    apps: z.enum(['always', 'if-declared', 'never']).optional(),
    /** A local server only: answer its `roots/list` with the client's roots. */
    roots: z.boolean().optional(),
  })
  .strict();

const FanOutSchema = z.union([
  z.literal(false),
  z
    .object({
      /** Tools that run on several sites without asking the user (for servers that don't mark read-only tools). */
      include: z.array(z.string().regex(TOOL_NAME, 'must be an MCP tool name')).min(1).max(200).optional(),
      /** Tools that never run on several sites. */
      exclude: z.array(z.string().regex(TOOL_NAME, 'must be an MCP tool name')).min(1).max(200).optional(),
    })
    .strict(),
]);
export type FanOut = z.infer<typeof FanOutSchema>;

/**
 * A user site's URL: https (http only for loopback hosts), written exactly as it is used. The URL parser drops tabs and line
 * breaks and rewrites international hostnames, so a URL that changes when parsed could show the user one
 * host and connect to another. Only a missing `/` path is added.
 */
const userSiteUrl = z
  .string()
  .max(500)
  .refine((u) => {
    if (!/^[\x21-\x7e]+$/.test(u)) return false;
    try {
      const url = new URL(u);
      assertSecureUrl(u, 'URL');
      return !url.hash && (url.href === u || url.href === `${u}/`);
    } catch {
      return false;
    }
  }, 'must be an https URL (http only for loopback hosts) in plain ASCII, without spaces, a #fragment or anything the URL parser rewrites (such as upper-case or international hostnames)')
  .transform((u) => new URL(u).href);

/** A site the user adds from the chat or the CLI: like a named site, with its own URL and no auth of its own. */
export const UserSiteSchema = NamedSiteSchema.omit({ auth: true }).extend({ url: userSiteUrl }).strict();
export type UserSiteInput = z.infer<typeof UserSiteSchema>;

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
    /** Which content types plain MCP mode forwards in results, besides the built-in allowlist. Only with `"mcpMode": "plain"`. */
    forwardedContent: ForwardedContentSchema.optional(),
    /** What plain MCP mode passes on from the sites besides tool calls (opt-in). Only with `"mcpMode": "plain"`. */
    relay: RelaySchema.optional(),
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
    sites: z.union([z.array(siteName).min(1).max(MAX_SITES), z.record(z.string(), NamedSiteSchema)]).optional(),
    /** Tags for every site of the agent (see `PTC_ENV` environments). */
    tags: z.array(facet).max(20).optional(),
    /** The site for calls that name none. */
    defaultSite: z.string().max(253).optional(),
    /** `false` refuses sites added from the chat or the CLI (user-sites.json) for this agent. */
    userSites: z.boolean().optional(),
    /** Plain MCP mode: which tools run on several sites at once (`bridge_sites`); `false` for none. */
    fanOut: FanOutSchema.optional(),
    /** A short note from the user, added to the bridge's server instructions. */
    instructions: z.string().min(1).max(500).optional(),
    /** A local server's named setups, which environments select as `<agent>:<instance>`. */
    instances: z.record(z.string(), InstanceSchema).optional(),
  })
  .strict();

/** An environment: its selectors, and (object form) the parameters of the local servers it runs. */
const EnvironmentSchema = z.union([
  z.string().max(2000),
  z
    .object({
      /** What the environment is for: shown by `agents`, `list_agents` and the server instructions. */
      description: z.string().trim().min(1).max(500).optional(),
      /** Another environment whose selectors and own instances this one starts from. */
      extends: z.string().optional(),
      select: z.string().max(2000).optional(),
      /** Per local agent: this environment's own instance. */
      instances: z.record(z.string(), InstanceSchema).optional(),
    })
    .strict()
    .refine((e) => e.select !== undefined || e.extends !== undefined, 'needs "select", "extends" or both'),
]);
type EnvironmentInput = z.infer<typeof EnvironmentSchema>;

/** At most this many environments in one `extends` chain. */
const MAX_EXTENDS_DEPTH = 10;

export const INTEGRATION_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Environment names, as `PTC_ENV` gives them. */
export const ENVIRONMENT_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** `PTC_ENV=all` loads every agent and site, even with a default environment, so no profile can define it. */
export const ALL_ENVIRONMENT = 'all';

const FileSchema = z
  .object({
    default: z.string().regex(INTEGRATION_NAME).optional(),
    agents: z.record(z.string(), ProfileSchema),
    /** Named lists of selectors: which agents and sites to load (see activation.ts). */
    environments: z.record(z.string(), EnvironmentSchema).optional(),
    /**
     * MCP clients that run in a terminal and render no MCP Apps views, matched (case-insensitively, as a
     * part of the name) against the client's `clientInfo.name`. Kept only here: without it, no client counts
     * as one (see the README for a list to start from).
     */
    terminalClients: z.array(z.string().trim().min(1).max(100)).max(200).optional(),
    /** Log every request sent to an agent, like `PTC_LOG_PAYLOADS=1`: either one turns logging on. */
    logPayloads: z.boolean().optional(),
  })
  .strict();

export type ProfileInput = z.infer<typeof ProfileSchema>;
export type ForwardedTools = z.infer<typeof ForwardedToolsSchema>;

/** Profile fields of remote agents that a local server (`mcpTools.command`) has no use for. */
const LOCAL_REFUSED_FIELDS = ['preset', 'url', 'cardUrl', 'endpoint', 'allowedOrigins', 'auth', 'siteIdentity', 'sites', 'defaultSite', 'userSites', 'fanOut', 'quirks', 'forbiddenHint'] as const;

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

/** A named site of an agent. */
export interface NamedSite {
  label: string;
  url?: string;
  description?: string;
  /** Lowercase. */
  aliases: string[];
  /** Lowercase. */
  tags: string[];
  auth?: AuthConfig;
  /** Added by the user (user-sites.json), not by the profile file. */
  userAdded?: boolean;
}
export type OAuthConfig = z.infer<typeof OAuthAuth>;

export interface Integration {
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
  /** Set for a local server (plain MCP mode over stdio) instead of `mcpTools`: the program and its shared parameters. */
  local?: LocalServer;
  /** A local server's named instances. */
  instances?: Map<string, LocalInstance>;
  /** A local server's resolved setup in the loaded environment (set by activation). */
  localRun?: LocalRun;
  /** Set (always `plain`) when the bridge forwards the MCP server's own tools instead of using A2A. */
  mcpMode?: 'plain';
  /** Plain MCP mode's tool selection and name prefix. */
  forwardedTools?: ForwardedTools;
  /** Plain MCP mode's additions to the forwarded content types. */
  forwardedContent?: { mimeTypes: string[] };
  /** Plain MCP mode's opt-in relays. */
  relay?: { sampling?: boolean; resources?: boolean; prompts?: boolean; apps?: 'always' | 'if-declared' | 'never'; roots?: boolean };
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
  /** Set when `sites` are named sites: by label, in `sites` order. */
  namedSites?: Map<string, NamedSite>;
  /** Lowercase tags of the agent (all its sites). */
  tags: string[];
  /** The site (a member of `sites`) for calls that name none. */
  defaultSite?: string;
  /** The user's note for the server instructions. */
  instructions?: string;
  /** Which tools run on several sites at once (plain MCP mode). */
  fanOut?: FanOut;
  /** False when the profile refuses sites added by the user. */
  userSites?: boolean;
  /** Set when activation chose some of the agent's sites: saved sign-ins add no others. */
  sitesFixed?: boolean;
}

export interface Profiles {
  defaultAgent: string;
  integrations: Map<string, Integration>;
  /** Named selector lists from the profile file. */
  environments?: Record<string, string>;
  /** Per environment and local agent: the environment's own instance (the object form of an environment). */
  environmentInstances?: Record<string, Record<string, LocalInstance>>;
  /** What each environment is for, where the profile says. */
  environmentDescriptions?: Record<string, string>;
  /** The environment each one extends, where it does. */
  environmentParents?: Record<string, string>;
  /** Why the profile file's local servers were left out, when they were. */
  localServersSkipped?: string;
  /** Clients that render no views, by part of their `clientInfo.name` (the profile file's `terminalClients`). */
  terminalClients?: string[];
  /** The profile file's `logPayloads`: log every request sent to an agent, whatever `PTC_LOG_PAYLOADS` says. */
  logPayloads?: boolean;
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
export function resolveProfile(name: string, input: ProfileInput): Integration {
  const preset = input.preset ? PRESETS[input.preset] : {};
  const merged: ProfileInput = {
    ...preset,
    ...input,
    quirks: { ...preset.quirks, ...input.quirks },
    auth: input.auth ?? preset.auth,
  };
  const local = merged.mcpTools?.command !== undefined;
  if (merged.mcpTools) {
    const tools = merged.mcpTools;
    if (!tools.url && !local) throw new Error(`Integration "${name}": mcpTools needs url (a remote MCP server) or command (a local one)`);
    if (tools.url && local) throw new Error(`Integration "${name}": mcpTools.url and mcpTools.command exclude each other: set url for a remote MCP server, command for a local one`);
    const misplaced = (local ? REMOTE_ONLY_TOOL_FIELDS : LOCAL_ONLY_TOOL_FIELDS).filter((field) => tools[field] !== undefined);
    if (misplaced.length) {
      throw new Error(
        `Integration "${name}": mcpTools.${misplaced.join(', mcpTools.')} only appl${misplaced.length > 1 ? 'y' : 'ies'} to ${local ? 'a remote MCP server (mcpTools.url)' : 'a local server (mcpTools.command)'}`,
      );
    }
  }
  if (merged.instances && !local) throw new Error(`Integration "${name}": instances are for local servers (mcpTools.command)`);
  if (merged.relay?.roots !== undefined && !local) throw new Error(`Integration "${name}": relay.roots is for local servers (mcpTools.command); a remote server never gets the client's folders`);
  if (local) {
    if (merged.mcpMode !== 'plain') throw new Error(`Integration "${name}": a local server (mcpTools.command) needs "mcpMode": "plain"`);
    const remoteOnly = LOCAL_REFUSED_FIELDS.filter((field) => input[field] !== undefined);
    if (remoteOnly.length) throw new Error(`Integration "${name}": ${remoteOnly.join(', ')} ${remoteOnly.length > 1 ? "don't" : "doesn't"} apply to a local server (mcpTools.command)`);
  }
  if (merged.url) {
    if (merged.cardUrl || merged.endpoint || merged.mcpTools) {
      throw new Error(`Integration "${name}": url replaces cardUrl, endpoint and mcpTools; set only one of them`);
    }
  } else if (merged.mcpTools) {
    if (merged.cardUrl || merged.endpoint) throw new Error(`Integration "${name}": mcpTools replaces cardUrl and endpoint; set only one of them`);
    if (merged.streaming) throw new Error(`Integration "${name}": streaming is not available over MCP tools`);
  } else if (!merged.cardUrl && !merged.endpoint && !isNamed(merged.sites)) {
    // Named sites check their own URLs (namedSites).
    throw new Error(`Integration "${name}": set url, cardUrl, endpoint, mcpTools or a preset (or a url for each named site)`);
  }
  const mcp = merged.mcpTools;
  const hook = siteIdentityHook(merged.siteIdentity);
  if (merged.endpoint?.url.includes('{cloudId}') && !hook) {
    throw new Error(`Integration "${name}": {cloudId} in the endpoint needs "siteIdentity": "atlassian"`);
  }
  const plain = merged.mcpMode === 'plain';
  if (merged.forwardedTools && !plain) throw new Error(`Integration "${name}": forwardedTools is used only with "mcpMode": "plain"`);
  if (merged.relay && !plain) throw new Error(`Integration "${name}": relay is used only with "mcpMode": "plain"`);
  if (merged.forwardedContent && !plain) throw new Error(`Integration "${name}": forwardedContent is used only with "mcpMode": "plain"`);
  if (merged.fanOut !== undefined && !plain) throw new Error(`Integration "${name}": fanOut is used only with "mcpMode": "plain"`);
  if (merged.fanOut && merged.fanOut.include && merged.fanOut.exclude) throw new Error(`Integration "${name}": set fanOut.include or fanOut.exclude, not both`);
  if (plain) {
    // A JSON-RPC endpoint has no tools to forward. A card's binding is checked when connecting.
    if (merged.endpoint) throw new Error(`Integration "${name}": "mcpMode": "plain" needs an MCP server (url, cardUrl or mcpTools), not an endpoint`);
    const ignored = A2A_ONLY_FIELDS.filter((field) => input[field] !== undefined);
    if (ignored.length) throw new Error(`Integration "${name}": ${ignored.join(', ')} only apply to A2A, not to "mcpMode": "plain"`);
    if (merged.forwardedTools?.include && merged.forwardedTools.exclude) {
      throw new Error(`Integration "${name}": set forwardedTools.include or forwardedTools.exclude, not both`);
    }
    // `__` separates the prefix from the tool name. A prefix containing it could be the start of another
    // agent's names (`a` + `b__x` = `a__b` + `x`), letting one server's tool take another agent's name.
    const prefix = merged.forwardedTools?.prefix ?? name;
    if (prefix.includes('__')) {
      throw new Error(
        `Integration "${name}": the prefix of forwarded tools (${merged.forwardedTools?.prefix ? 'forwardedTools.prefix' : 'the agent name'}) must not contain "__"` +
          (merged.forwardedTools?.prefix ? '' : '; set forwardedTools.prefix'),
      );
    }
  }
  const named = isNamed(merged.sites) ? namedSites(name, merged, plain) : undefined;
  const sites = named ? [...named.keys()] : uniqueSites(name, (merged.sites as string[] | undefined) ?? [], merged.siteIdentity);
  let defaultSite: string | undefined;
  if (merged.defaultSite !== undefined) {
    // A2A calls choose their site from the request or the conversation (server.ts), so a default would be ignored.
    if (!plain) throw new Error(`Integration "${name}": defaultSite is used only with "mcpMode": "plain"`);
    defaultSite = named ? findSite({ sites, namedSites: named }, merged.defaultSite) : matchSite(merged.defaultSite, sites, siteIdentityHook(merged.siteIdentity));
    if (!defaultSite) throw new Error(`Integration "${name}": defaultSite "${merged.defaultSite}" is not one of its sites (${sites.join(', ') || 'none'})`);
  }
  return {
    name,
    description: merged.description,
    ...(merged.url ? { url: merged.url } : {}),
    ...(merged.allowedOrigins ? { allowedOrigins: merged.allowedOrigins } : {}),
    cardUrl: merged.cardUrl,
    endpoint: merged.endpoint,
    ...(mcp && !local
      ? { mcpTools: { url: mcp.url!, version: mcp.version ?? '1.0', tools: toolNames(mcp.toolPrefix, mcp.toolSuffix, mcp.tools) } }
      : {}),
    ...(local ? { local: localServer(mcp!) } : {}),
    ...(merged.instances ? { instances: namedInstances(`Integration "${name}"`, merged.instances) } : {}),
    ...(plain ? { mcpMode: 'plain' as const } : {}),
    ...(merged.forwardedTools ? { forwardedTools: merged.forwardedTools } : {}),
    streaming: merged.streaming,
    auth: merged.auth ?? (local ? { type: 'none' } : { type: 'oauth' }),
    quirks: merged.quirks ?? {},
    forbiddenHint: merged.forbiddenHint,
    ...(merged.metadata ? { metadata: merged.metadata } : {}),
    ...(merged.siteMetadata ? { siteMetadata: normaliseSiteKeys(`Integration "${name}"`, merged.siteMetadata, merged.siteIdentity) } : {}),
    ...(merged.defaultTarget ? { defaultTarget: merged.defaultTarget } : {}),
    sites,
    ...(named ? { namedSites: named } : {}),
    tags: (merged.tags ?? []).map((t) => t.toLowerCase()),
    ...(defaultSite ? { defaultSite } : {}),
    ...(merged.instructions ? { instructions: merged.instructions } : {}),
    ...(merged.fanOut !== undefined ? { fanOut: merged.fanOut } : {}),
    ...(merged.forwardedContent ? { forwardedContent: merged.forwardedContent } : {}),
    ...(merged.relay ? { relay: merged.relay } : {}),
    ...(merged.userSites !== undefined ? { userSites: merged.userSites } : {}),
    ...(merged.siteIdentity ? { siteIdentity: merged.siteIdentity } : {}),
    targets: Object.entries(merged.targets ?? {}).map(([targetName, t]) => {
      if (!INTEGRATION_NAME.test(targetName)) {
        throw new Error(`Integration "${name}": target names must be lowercase letters, digits, - and _ (got "${targetName}")`);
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

const isNamed = (sites: ProfileInput['sites']): boolean => sites !== undefined && !Array.isArray(sites);

/** Named sites, checked: labels, a URL for each site the agent's own server can't serve, unique aliases. */
function namedSites(name: string, merged: ProfileInput, plain: boolean): Map<string, NamedSite> {
  const owner = `Integration "${name}"`;
  const input = merged.sites as Record<string, z.infer<typeof NamedSiteSchema>>;
  // For now named sites route plain MCP mode; A2A agents keep hostname sites.
  if (!plain) throw new Error(`${owner}: named sites (an object of sites) need "mcpMode": "plain"; A2A agents list sites as hostnames`);
  if (merged.siteIdentity) throw new Error(`${owner}: siteIdentity needs hostname sites (a list), not named sites`);
  const labels = Object.keys(input);
  if (!labels.length) throw new Error(`${owner}: sites is empty`);
  if (labels.length > MAX_SITES) throw new Error(`${owner}: at most ${MAX_SITES} sites`);
  const fallback = merged.mcpTools?.url ?? merged.url ?? merged.cardUrl;
  const taken = new Map<string, string>();
  const sites = new Map<string, NamedSite>();
  for (const label of labels) {
    if (!SITE_LABEL.test(label)) throw new Error(`${owner}: site label "${label}" must be 1-32 lowercase letters, digits and -, starting with a letter or digit`);
    taken.set(label, label);
  }
  for (const label of labels) {
    const site = input[label]!;
    if (!site.url) {
      if (!fallback) throw new Error(`${owner}: site ${label} has no url, and the agent has no MCP server of its own`);
      if (merged.mcpTools?.url && isEndpointTemplate(merged.mcpTools.url)) {
        throw new Error(`${owner}: site ${label} has no url, and mcpTools.url is per site ({site}), which needs hostname sites`);
      }
    }
    const aliases = [...new Set((site.aliases ?? []).map((a) => a.toLowerCase()))];
    for (const alias of aliases) {
      const other = taken.get(alias);
      if (other && other !== label) throw new Error(`${owner}: alias "${alias}" of site ${label} is already ${other === alias ? 'a site label' : `an alias of site ${other}`}`);
      taken.set(alias, label);
    }
    sites.set(label, {
      label,
      ...(site.url ? { url: site.url } : {}),
      ...(site.description ? { description: site.description } : {}),
      aliases,
      tags: [...new Set((site.tags ?? []).map((t) => t.toLowerCase()))],
      ...(site.auth ? { auth: site.auth } : {}),
    });
  }
  return sites;
}

/** Why an agent takes no sites from the user, or undefined when it does. */
export function userSitesRefused(profile: Integration): string | undefined {
  if (profile.mcpMode !== 'plain') return `agent ${profile.name} is not in plain MCP mode`;
  if (profile.local) return `agent ${profile.name} is a local server; its instances are set in the profile file`;
  if (!profile.namedSites) return `agent ${profile.name} has no named sites (its sites, if any, are hostnames)`;
  if (profile.userSites === false) return `the profile of ${profile.name} doesn't allow adding sites ("userSites": false)`;
  return undefined;
}

/**
 * A site the user adds to `profile`, checked like a profile's named sites: the label and
 * aliases must be free among all its sites (the profile's included, active or not).
 */
export function newUserSite(profile: Integration, label: string, input: unknown): NamedSite {
  const refused = userSitesRefused(profile);
  if (refused) throw new Error(`Can't add a site: ${refused}`);
  if (!SITE_LABEL.test(label)) throw new Error(`Site label "${label.slice(0, 40)}" must be 1-32 lowercase letters, digits and -, starting with a letter or digit`);
  const parsed = UserSiteSchema.safeParse(input);
  if (!parsed.success) throw new Error(`Invalid site ${label}:\n${formatIssues(parsed.error)}`);
  if (profile.namedSites!.size >= MAX_SITES) throw new Error(`Agent ${profile.name} already has ${MAX_SITES} sites, the most it can have`);
  const taken = new Map<string, string>();
  for (const site of profile.namedSites!.values()) {
    taken.set(site.label, `site ${site.label}`);
    for (const alias of site.aliases) taken.set(alias, `an alias of site ${site.label}`);
  }
  const credential = inheritedCredential(profile);
  if (credential) {
    const origin = new URL(parsed.data.url).origin;
    const trusted = trustedOrigins(profile);
    if (!trusted.includes(origin)) {
      throw new Error(
        `A site of ${profile.name} would get ${credential}, so it must be on one of its own origins ` +
          `(${trusted.join(', ') || 'none'}), not ${origin}. Whoever manages the profile can add the site there, or its origin to "allowedOrigins".`,
      );
    }
  }
  const aliases = [...new Set((parsed.data.aliases ?? []).map((a) => a.toLowerCase()))];
  for (const name of [label, ...aliases]) {
    const owner = taken.get(name);
    if (owner) throw new Error(`Agent ${profile.name} already has "${name}" (${owner})`);
  }
  if (aliases.includes(label)) throw new Error(`Site ${label} has its own label as an alias`);
  return {
    label,
    url: parsed.data.url,
    ...(parsed.data.description ? { description: parsed.data.description } : {}),
    aliases,
    tags: [...new Set((parsed.data.tags ?? []).map((t) => t.toLowerCase()))],
    userAdded: true,
  };
}

/**
 * The credential a site without auth of its own takes from its agent, described for the user; undefined
 * when it takes none. Header secrets and OAuth set up in the profile (a client, endpoints or a resource)
 * are the agent's; OAuth by discovery and dynamic registration is a new sign-in for each server.
 */
export function inheritedCredential(profile: Pick<Integration, 'auth'>): string | undefined {
  const { auth } = profile;
  if (auth.type === 'header') return `the integration's secret header ${auth.name}`;
  if (auth.type === 'oauth' && (auth.clientId || auth.authorizationEndpoint || auth.tokenEndpoint || auth.issuer || auth.resource)) {
    return `a sign-in with the integration's OAuth ${auth.clientId ? `client ${auth.clientId}` : 'settings'}`;
  }
  return undefined;
}

/** Origins the profile itself names for the agent: its URLs, its own named sites (not added ones) and allowedOrigins. */
export function trustedOrigins(profile: Integration): string[] {
  const urls = [profile.url, profile.cardUrl, profile.endpoint?.url, profile.mcpTools?.url];
  for (const site of profile.namedSites?.values() ?? []) if (!site.userAdded) urls.push(site.url);
  const origins = new Set<string>(profile.allowedOrigins ?? []);
  for (const u of urls) {
    // A {site} template in the host names no fixed origin; one in the path leaves it as it is.
    const head = u?.match(/^[a-z]+:\/\/[^/?#]+/i)?.[0];
    if (!head || isEndpointTemplate(head)) continue;
    try {
      origins.add(new URL(head).origin);
    } catch {
      // Checked when the profile was parsed.
    }
  }
  return [...origins];
}

/**
 * The site `input` names, for an agent: a label or alias (case-insensitive) of a named site,
 * else a hostname as the agent's site identity hook normalises it.
 */
export function findSite(profile: Pick<Integration, 'sites' | 'namedSites' | 'siteIdentity'>, input: string): string | undefined {
  if (profile.namedSites) {
    const key = input.trim().toLowerCase();
    for (const site of profile.namedSites.values()) if (site.label === key || site.aliases.includes(key)) return profile.sites.includes(site.label) ? site.label : undefined;
    return undefined;
  }
  return matchSite(input, profile.sites, siteIdentityHook(profile.siteIdentity));
}

/** The auth settings for one site: the site's own, else the agent's. */
export function authFor(profile: Integration, site: string | undefined): AuthConfig {
  return (site && profile.namedSites?.get(site)?.auth) || profile.auth;
}

/** One line per site, for tool descriptions and instructions: `prod-eu: Production, EU (aliases: eu; tags: prod, eu)`. */
export function describeSiteFacets(profile: Integration, site: string): string {
  const named = profile.namedSites?.get(site);
  if (!named) return site;
  const facets = [named.aliases.length ? `aliases: ${named.aliases.join(', ')}` : '', named.tags.length ? `tags: ${named.tags.join(', ')}` : ''].filter(Boolean);
  return `${site}${named.description ? `: ${named.description}` : ''}${facets.length ? ` (${facets.join('; ')})` : ''}`;
}

/** A site from the profile file, with bare names expanded only by the profile's own hook. */
function profileSite(owner: string, site: string, kind: SiteIdentityKind | undefined): string {
  const host = normaliseSite(site, siteIdentityHook(kind));
  if (!host) throw new Error(`${owner}: site "${site}" is not a hostname (a bare name such as "abc" needs "siteIdentity": "atlassian")`);
  return host;
}

function uniqueSites(agent: string, sites: string[], kind: SiteIdentityKind | undefined): string[] {
  const hosts = sites.map((s) => profileSite(`Integration "${agent}"`, s, kind));
  const duplicate = hosts.find((h, i) => hosts.indexOf(h) !== i);
  if (duplicate) throw new Error(`Integration "${agent}": site ${duplicate} is listed twice`);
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
export function rawMetadata(profile: Integration, target: Target | undefined, site: string | undefined): Record<string, unknown> {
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

/**
 * The profile file's entries are under `integrations`, or under `agents` in files from before the rename: A2A
 * agents, remote MCP servers and local ones alike. Read as `agents` from here on; both at once is refused.
 */
export const INTEGRATIONS_KEY = 'integrations';
export const LEGACY_INTEGRATIONS_KEY = 'agents';

/** The key a profile file keeps its integrations under: `integrations` unless only `agents` is there. */
export function integrationsKey(raw: unknown): typeof INTEGRATIONS_KEY | typeof LEGACY_INTEGRATIONS_KEY {
  const has = (key: string) => typeof raw === 'object' && raw !== null && !Array.isArray(raw) && Object.hasOwn(raw, key);
  return !has(INTEGRATIONS_KEY) && has(LEGACY_INTEGRATIONS_KEY) ? LEGACY_INTEGRATIONS_KEY : INTEGRATIONS_KEY;
}

function withLegacyKey(raw: unknown, source: string): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || !Object.hasOwn(raw, INTEGRATIONS_KEY)) return raw;
  const { [INTEGRATIONS_KEY]: integrations, ...rest } = raw as Record<string, unknown>;
  if (Object.hasOwn(rest, LEGACY_INTEGRATIONS_KEY)) {
    throw new Error(`Invalid ${source}: it has both "${INTEGRATIONS_KEY}" and "${LEGACY_INTEGRATIONS_KEY}"; keep one ("${INTEGRATIONS_KEY}" is the current name)`);
  }
  return { ...rest, [LEGACY_INTEGRATIONS_KEY]: integrations };
}

export function parseProfiles(raw: unknown, source = 'profiles'): Profiles {
  const key = integrationsKey(raw);
  const parsed = FileSchema.safeParse(withLegacyKey(raw, source));
  if (!parsed.success) {
    // Name the key as the file has it.
    const issues = formatIssues(parsed.error).replace(/^( {2})agents(\.|:)/gm, `$1${key}$2`);
    throw new Error(`Invalid ${source}:\n${issues}`);
  }
  const badNames = Object.keys(parsed.data.agents).filter((n) => !INTEGRATION_NAME.test(n));
  if (badNames.length) {
    throw new Error(`Invalid ${source}: integration names must be lowercase letters, digits, - and _ (got ${badNames.join(', ')})`);
  }
  const agents = new Map<string, Integration>();
  for (const [name, input] of Object.entries(parsed.data.agents)) agents.set(name, resolveProfile(name, input));
  if (agents.size === 0) throw new Error(`Invalid ${source}: no integrations defined`);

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
    const checkSites = (owner: string, receiver: Integration, bySite: Record<string, unknown> | undefined) => {
      for (const site of Object.keys(bySite ?? {})) {
        if (receiver.sites.length && !receiver.sites.includes(site)) {
          throw new Error(`Invalid ${source}: ${owner} has siteMetadata for ${site}, which is not one of agent ${receiver.name}'s sites`);
        }
      }
    };
    checkSites(`agent ${profile.name}`, profile, profile.siteMetadata);
    const routes: { owner: string; receiver: Integration; target?: Target }[] = [{ owner: `agent ${profile.name}`, receiver: profile }];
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
  let environments: Record<string, string> | undefined;
  let environmentInstances: Record<string, Record<string, LocalInstance>> | undefined;
  let environmentDescriptions: Record<string, string> | undefined;
  let environmentParents: Record<string, string> | undefined;
  const definitions = parsed.data.environments ?? {};
  for (const env of Object.keys(definitions)) {
    if (!ENVIRONMENT_NAME.test(env)) throw new Error(`Invalid ${source}: environment names must be lowercase letters, digits, - and _ (got "${env}")`);
    if (env === ALL_ENVIRONMENT) throw new Error(`Invalid ${source}: the environment name "${ALL_ENVIRONMENT}" is reserved: PTC_ENV=${ALL_ENVIRONMENT} loads every agent and site`);
  }
  for (const [env, definition] of Object.entries(definitions)) {
    const { select, instances } = resolveEnvironment(definitions, env, source);
    (environments ??= {})[env] = select;
    if (typeof definition !== 'string') {
      if (definition.description) (environmentDescriptions ??= {})[env] = definition.description;
      if (definition.extends) (environmentParents ??= {})[env] = definition.extends;
    }
    if (!instances) continue;
    for (const agent of Object.keys(instances)) {
      const profile = agents.get(agent);
      if (!profile) throw new Error(`Invalid ${source}: environment ${env} has instances.${agent}, but there is no agent ${agent}`);
      if (!profile.local) throw new Error(`Invalid ${source}: environment ${env} has instances.${agent}, but agent ${agent} is not a local server (mcpTools.command)`);
    }
    (environmentInstances ??= {})[env] = instances;
  }
  const { terminalClients, logPayloads } = parsed.data;
  return {
    defaultAgent,
    integrations: agents,
    ...(environments ? { environments } : {}),
    ...(environmentInstances ? { environmentInstances } : {}),
    ...(environmentDescriptions ? { environmentDescriptions } : {}),
    ...(environmentParents ? { environmentParents } : {}),
    ...(terminalClients ? { terminalClients } : {}),
    ...(logPayloads !== undefined ? { logPayloads } : {}),
  };
}

/**
 * An environment's selectors and own instances, with those of the environments it extends first: its own
 * selectors come after the parent's (exclusions apply after every inclusion, so `!x` can drop what the parent
 * selects), and its own instance of an agent replaces the parent's.
 */
function resolveEnvironment(
  definitions: Record<string, EnvironmentInput>,
  env: string,
  source: string,
  chain: string[] = [],
): { select: string; instances?: Record<string, LocalInstance> } {
  const definition = definitions[env]!;
  if (typeof definition === 'string') return { select: definition };
  const own = definition.select ?? '';
  const parentName = definition.extends;
  if (parentName === undefined) return { select: own, ...(definition.instances ? { instances: definition.instances } : {}) };
  const path = [...chain, env];
  if (parentName === ALL_ENVIRONMENT) throw new Error(`Invalid ${source}: environment ${env} extends "${ALL_ENVIRONMENT}", which is not an environment of the profile`);
  if (!Object.hasOwn(definitions, parentName)) throw new Error(`Invalid ${source}: environment ${env} extends ${parentName}, which the profile doesn't define`);
  if (path.includes(parentName)) throw new Error(`Invalid ${source}: environments extend each other in a loop: ${[...path, parentName].join(' -> ')}`);
  if (path.length >= MAX_EXTENDS_DEPTH) throw new Error(`Invalid ${source}: environment ${env} is more than ${MAX_EXTENDS_DEPTH} environments deep in "extends"`);
  const parent = resolveEnvironment(definitions, parentName, source, path);
  // A parent's own instance of a local server is not inherited when this environment leaves the server out
  // (`!x`) or picks one of its named instances (`x:name`): this environment's choice wins.
  const overridden = new Set<string>();
  for (const raw of own.split(',')) {
    const item = raw.trim();
    const excluded = item.startsWith('!') ? item.slice(1).trim() : undefined;
    if (excluded && !excluded.includes(':')) overridden.add(excluded);
    else if (!excluded && item.includes(':') && !item.startsWith('tag:')) overridden.add(item.slice(0, item.indexOf(':')).trim());
  }
  const inherited = Object.fromEntries(Object.entries(parent.instances ?? {}).filter(([agent]) => !overridden.has(agent)));
  const instances = Object.keys(inherited).length || definition.instances ? { ...inherited, ...definition.instances } : undefined;
  return { select: [parent.select, own].filter((s) => s.trim()).join(', '), ...(instances ? { instances } : {}) };
}

/** Built-in configuration when no profile file exists: just Rovo. */
export function defaultProfiles(): Profiles {
  return parseProfiles({ integrations: { [DEFAULT_AGENT]: { preset: 'rovo' } } }, 'built-in profiles');
}

/** The real file system and user, for the ownership check of local servers. */
export const realOwnership = (): OwnershipDeps => ({
  stat,
  realpath,
  uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
  platform: process.platform,
  env: process.env,
});

/**
 * Leaves out the local servers when the profile file may not start programs (see local.ts), with the reason
 * in `localServersSkipped`. Environments keep naming them: their selectors then match nothing.
 */
export async function checkLocalServers(profiles: Profiles, file: string, deps: OwnershipDeps = realOwnership(), opened?: Stats): Promise<Profiles> {
  const local = [...profiles.integrations.values()].filter((p) => p.local).map((p) => p.name);
  if (!local.length) return profiles;
  const refused = await localServersRefused(file, deps, opened);
  if (!refused) return profiles;
  const agents = new Map([...profiles.integrations].filter(([, p]) => !p.local));
  const environmentInstances = Object.fromEntries(
    Object.entries(profiles.environmentInstances ?? {}).map(([env, byAgent]) => [env, Object.fromEntries(Object.entries(byAgent).filter(([agent]) => agents.has(agent)))]),
  );
  return {
    ...profiles,
    integrations: agents,
    environmentInstances,
    localServersSkipped: `the local servers ${local.join(', ')} are left out: ${refused}`,
  };
}

/**
 * The profile file's text and the stats of the very file read (one descriptor for both, so the ownership check
 * sees what was read); undefined when there is no file.
 */
export async function readProfileFile(file: string): Promise<{ text: string; stats: Stats } | undefined> {
  let handle;
  try {
    handle = await open(file, 'r');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  try {
    const stats = await handle.stat();
    return { text: await handle.readFile('utf8'), stats };
  } finally {
    await handle.close();
  }
}

export async function loadProfiles(file: string, deps?: OwnershipDeps): Promise<Profiles> {
  const read = await readProfileFile(file);
  if (!read) return defaultProfiles();
  const { text } = read;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  return checkLocalServers(parseProfiles(raw, file), file, deps, read.stats);
}

/** Reads a secret from its (prefixed) environment variable. */
export function readSecret(envName: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!isSecretEnv(envName)) throw new Error(`Secrets must come from ${SECRET_ENV_PREFIX}* (or ${LEGACY_SECRET_ENV_PREFIX}*) variables`);
  const value = env[envName];
  if (!value) throw new Error(`Environment variable ${envName} is not set`);
  return value;
}
