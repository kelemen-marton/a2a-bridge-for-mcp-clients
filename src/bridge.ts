/** Wires one agent profile (and site) to card discovery, authentication and an A2A client (or MCP tools). */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { A2AClient, JsonRpcError, type AgentClient, type Quirks } from './a2a.ts';
import { advertisesExtendedCard, cardShape, fetchAgentCard, mergeCards, oauthHints, type AgentCard, type Endpoint } from './card.ts';
import { bindingFromCard, confirmMcpCard, findStaticCard, staticCardUrls, type CardBinding } from './discovery.ts';
import { credentialsFile, type Config } from './config.ts';
import { assertNoDowngrade, assertSecureUrl, errorMessage, HttpError, type FetchFn } from './http.ts';
import { log } from './log.ts';
import { DiscoveryError, McpProtocolError, McpToolError, McpToolsClient } from './mcp-tools.ts';
import { LocalProcessTransport, RestartPolicy } from './local-process.ts';
import { MAX_TOOL_RESULT_BYTES, PlainMcpClient } from './plain-client.ts';
import { configuredAuthServer, discoverAuthServer, OAuthSession } from './oauth.ts';
import { authFor, inheritedCredential, readSecret, trustedOrigins, type Integration, type Profiles } from './profiles.ts';
import { fillEndpoint, isAtlassianIssuer, normaliseSite, siteIdentityHook, SiteMismatchError, type SiteIdentity, type SiteIdentityHook } from './sites.ts';
import { AuthStore, withLocks, type StoredAuth } from './store.ts';

export interface Bridge {
  profile: Integration;
  /** The configured site this bridge signs in to, if the profile lists sites. */
  site?: string;
  card: AgentCard;
  endpoint: Endpoint;
  /** Whether ask_agent streams (card capability, unless the profile overrides it; never over MCP tools). */
  streaming: boolean;
  quirks: Quirks;
  /** Present for OAuth agents. */
  oauth?: OAuthSession;
  client: AgentClient;
  /** Plain MCP mode: the client that lists and calls the server's own tools, and relays what the server sends. */
  plain?: PlainMcpClient;
  /** Ends what the connection keeps open (plain mode's MCP session and its standing stream). */
  close(): Promise<void>;
  /**
   * Which site the current sign-in belongs to (may sign in first). Throws when
   * it is not the configured site, after dropping the wrong tokens.
   */
  identify(): Promise<SiteIdentity | undefined>;
  /**
   * The card to work with: the public card, else the card served next to the
   * endpoint, merged with the authenticated extended card when offered
   * (fetching them may sign in), and the streaming support that follows.
   * `hasCard` is false when there is no card at all.
   */
  resolved(): Promise<{ card: AgentCard; hasCard: boolean; streaming: boolean }>;
  /** The merged card if the authenticated cards were already fetched; never signs in. */
  knownCard(): AgentCard | undefined;
}

/**
 * The sites a saved sign-in's token names, read by the site identity hook
 * only when the sign-in comes from the hook's own provider.
 */
function tokenSites(hook: SiteIdentityHook | undefined, saved: StoredAuth): ReturnType<SiteIdentityHook['tokenSites']> {
  if (!hook || !saved.tokens || !hook.acceptsIssuer(saved.issuer)) return undefined;
  return hook.tokenSites(saved.tokens.accessToken);
}

/**
 * Sites an agent has a saved sign-in for: `<agent>@<host>.json` files with
 * tokens, plus the single sign-in's site once its host is known. Signing in
 * with `login --site` is therefore all it takes to add a site.
 */
export async function savedSites(config: Config, agent: string, hook?: SiteIdentityHook): Promise<string[]> {
  let files: string[];
  try {
    files = await readdir(config.credentialsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const hosts: string[] = [];
  for (const file of files) {
    if (!file.startsWith(`${agent}@`) || !file.endsWith('.json')) continue;
    const host = file.slice(agent.length + 1, -'.json'.length);
    if (normaliseSite(host) !== host) continue;
    const saved = await new AuthStore(join(config.credentialsDir, file)).load().catch(() => undefined);
    if (!saved?.tokens) continue;
    // A sign-in the site identity hook can read counts only once it was confirmed for this site.
    if (tokenSites(hook, saved)?.cloudIds.length && saved.site?.host !== host) continue;
    hosts.push(host);
  }
  const single = await new AuthStore(credentialsFile(config, agent)).load().catch(() => undefined);
  const host = single?.tokens ? single.site?.host : undefined;
  if (host && !hosts.includes(host)) hosts.push(host);
  return hosts.sort();
}

export interface SignIn {
  /** The site, or undefined for an agent's single sign-in. */
  site?: string;
  state: 'signed-in' | 'expired' | 'not-signed-in';
  identity?: SiteIdentity;
}

/**
 * The saved sign-ins of an OAuth agent, read from disk only: no browser, no
 * network. One entry per site, or one for an agent without sites.
 */
export async function signIns(config: Config, profile: Integration, now = Date.now()): Promise<SignIn[]> {
  const load = (site?: string) => new AuthStore(credentialsFile(config, profile.name, site)).load().catch(() => undefined);
  const single = profile.sites.length ? await load() : undefined;
  const read = async (site: string | undefined): Promise<SignIn> => {
    let saved = await load(site);
    // A single sign-in confirmed for this site is moved to the site's file on first use.
    if (site && !saved?.tokens && single?.tokens && single.site?.host === site) saved = single;
    const tokens = saved?.tokens;
    const expired = tokens?.expiresAt !== undefined && tokens.expiresAt <= now && !tokens.refreshToken;
    const claims = saved ? tokenSites(siteIdentityHook(profile.siteIdentity), saved) : undefined;
    // Prefer the identity confirmed at sign-in; else what the token itself says.
    const identity: SiteIdentity | undefined =
      saved?.site ??
      (claims?.cloudIds.length
        ? { cloudId: claims.cloudIds[0]!, ...(claims.orgId ? { orgId: claims.orgId } : {}), ...(claims.accountId ? { accountId: claims.accountId } : {}) }
        : undefined);
    return {
      ...(site ? { site } : {}),
      state: !tokens ? 'not-signed-in' : expired ? 'expired' : 'signed-in',
      ...(tokens && identity ? { identity } : {}),
    };
  };
  if (!profile.sites.length) return [await read(undefined)];
  return Promise.all(profile.sites.map(read));
}

/** Adds each agent's saved sites to its configured ones (configured first). Sites are only ever added. */
export async function addSavedSites(config: Config, profiles: Profiles | Iterable<Integration>): Promise<void> {
  const list = 'integrations' in profiles ? profiles.integrations.values() : profiles;
  for (const profile of list) {
    // Named sites are labels from the profile, and activation may have chosen some sites on purpose.
    if (profile.namedSites || profile.sitesFixed) continue;
    for (const host of await savedSites(config, profile.name, siteIdentityHook(profile.siteIdentity))) {
      if (!profile.sites.includes(host)) profile.sites.push(host);
    }
  }
}

/**
 * Before signing in to a site, reuse a saved sign-in of the same agent that
 * belongs to it: the single sign-in from before sites existed, one saved
 * under a site name its token was never confirmed for (a mistyped
 * `login --site`), or one confirmed for another name of the same site (same
 * cloud id: the site was renamed, or the new name is its custom domain). A
 * site is identified by its cloud id, so the sign-in moves to the new name.
 */
async function adoptSavedCredentials(config: Config, profile: Integration, site: string, fetchFn: FetchFn): Promise<void> {
  const target = new AuthStore(credentialsFile(config, profile.name, site));
  if ((await target.load())?.tokens) return;
  let files: string[];
  try {
    files = await readdir(config.credentialsDir);
  } catch {
    return;
  }
  const candidates = files
    .filter((f) => f === `${profile.name}.json` || (f.startsWith(`${profile.name}@`) && f.endsWith('.json')))
    .filter((f) => f !== `${profile.name}@${site}.json`);
  // Without a site identity hook, only a sign-in already recorded for this site is reused.
  const hook = siteIdentityHook(profile.siteIdentity);
  let cloudId: string | undefined;
  for (const file of candidates) {
    const store = new AuthStore(join(config.credentialsDir, file));
    const saved = await store.load().catch(() => undefined);
    if (!saved?.tokens) continue;
    // A sign-in confirmed for another name the profile still lists stays with that name: moving it between
    // names on each use would never settle (two names for one site).
    if (saved.site?.host && saved.site.host !== site && profile.sites.includes(saved.site.host)) continue;
    const named = file === `${profile.name}.json` ? undefined : file.slice(profile.name.length + 1, -'.json'.length);
    const confirmedElsewhere = named !== undefined && saved.site?.host === named;
    const claims = tokenSites(hook, saved);
    let belongs = saved.site?.host === site;
    if (hook && !belongs && (confirmedElsewhere ? saved.site?.cloudId : claims?.cloudIds.length)) {
      // An unknown site fails here; login reports that itself.
      cloudId ??= await hook.lookup(site, fetchFn).catch(() => '');
      belongs = cloudId !== '' && (confirmedElsewhere ? saved.site?.cloudId === cloudId : claims!.cloudIds.includes(cloudId));
    }
    if (!belongs) continue;
    try {
      // Record the site it was matched to, so the moved sign-in counts as that site.
      const confirmed: SiteIdentity =
        saved.site?.host === site
          ? saved.site
          : {
              host: site,
              cloudId: cloudId!,
              ...(claims?.orgId ? { orgId: claims.orgId } : {}),
              ...(saved.site?.accountId && saved.site.accountId === claims?.accountId ? { accountId: saved.site.accountId } : {}),
              ...(saved.site?.accountName && saved.site.accountId === claims?.accountId ? { accountName: saved.site.accountName } : {}),
            };
      // Under both sites' locks (in one order, see withLocks), re-reading both: a concurrent refresh's rotated
      // token is not lost, and a sign-in that appeared for the target meanwhile is never overwritten.
      const moved = await withLocks([store, target], async () => {
        const current = await store.load();
        if (!current?.tokens) return false;
        if ((await target.load())?.tokens) return false;
        await target.save({ ...current, site: confirmed });
        await store.clear();
        return true;
      });
      if (moved && confirmedElsewhere) log(`${profile.name}: ${named} is now ${site} (same site); moved its sign-in`);
      else if (moved) log(`${profile.name}: reusing the saved sign-in from ${file} for ${site}`);
      return;
    } catch (err) {
      log(`${profile.name}: could not reuse ${file} for ${site}: ${errorMessage(err)}`);
      return;
    }
  }
}

/** Quirks from the profile (the Rovo preset turns on the delta quirk); never implied by a host. */
export function resolveQuirks(profile: Integration): Quirks {
  return { streamDeltasWithoutAppend: profile.quirks.streamDeltasWithoutAppend ?? false };
}

interface FoundAgent {
  /** The public card: the profile's `cardUrl`, or a static card found from its `url`; else empty. */
  card: AgentCard;
  cardUrl?: string;
  /** The binding the card names; for a `url` profile without a usable card, its MCP tools. */
  binding?: CardBinding;
  /** For the discovery error: what was tried before the MCP tools. */
  tried?: string;
}

/**
 * Public discovery results (agent cards, authorization server metadata) shared by the connections
 * of all sites of an agent for `ttlMs`: N sites of one service fetch them once, not N times. Keyed
 * by the fetch function too (tests pass their own); failures are not kept; callers get a copy.
 */
const discovered = new WeakMap<FetchFn, Map<string, { at: number; value: Promise<unknown> }>>();
export async function sharedDiscovery<T>(fetchFn: FetchFn, key: string, ttlMs: number, load: () => Promise<T>, reload = false): Promise<T> {
  let byKey = discovered.get(fetchFn);
  if (!byKey) discovered.set(fetchFn, (byKey = new Map()));
  const now = Date.now();
  for (const [k, entry] of byKey) if (now - entry.at > ttlMs) byKey.delete(k);
  // A refresh reads them again, and the new result serves the other sites too.
  let entry = reload ? undefined : byKey.get(key);
  if (!entry) {
    const value = load();
    const stored = { at: now, value };
    byKey.set(key, stored);
    value.catch(() => {
      if (byKey.get(key) === stored) byKey.delete(key);
    });
    entry = stored;
  }
  return structuredClone((await entry.value) as T);
}

/**
 * The card and binding of a profile with `cardUrl` (fetched, as always) or
 * `url` (found along the fallback chain in discovery.ts). Profiles with
 * `endpoint` or `mcpTools` name their binding themselves.
 */
async function findAgent(profile: Integration, site: string | undefined, fetchFn: FetchFn, ttlMs: number, reload: boolean): Promise<FoundAgent> {
  const label = `${profile.name}${site ? `@${site}` : ''}`;
  const options = { ...(site ? { site } : {}), fetchFn, log: (m: string) => log(`${label}: ${m}`), hook: siteIdentityHook(profile.siteIdentity) };
  if (profile.cardUrl) {
    const cardUrl = profile.cardUrl;
    const card = await sharedDiscovery(fetchFn, `card ${cardUrl}`, ttlMs, () => fetchAgentCard(cardUrl, fetchFn), reload);
    if (profile.mcpTools || profile.endpoint) return { card, cardUrl: profile.cardUrl };
    const binding = await bindingFromCard(card, profile.cardUrl, options);
    if (!binding) throw new Error('Agent card does not advertise a JSON-RPC interface or the MCP tools binding');
    return { card, cardUrl: profile.cardUrl, binding };
  }
  if (!profile.url) return { card: {} };
  const search = await findStaticCard(profile.url, fetchFn);
  const tried = search.tried;
  if (search.card && search.cardUrl) {
    const binding = await bindingFromCard(search.card, search.cardUrl, options);
    if (binding) return { card: search.card, cardUrl: search.cardUrl, binding };
    tried.push(`${search.cardUrl} (names no JSON-RPC interface or MCP tools binding)`);
  }
  const listed = `Tried the agent card at ${tried.join(', ')}. `;
  // Only a clear "no card" leads to the MCP server, which gets credentials: a card host that is down
  // or rate-limited must not receive them (the next call tries again).
  if (search.unsure) {
    throw new DiscoveryError(`${label}: could not check for a static agent card, so the URL is not treated as an MCP server yet; try again. ${listed.trim()}`);
  }
  // A .json URL is a card, not an MCP server.
  if (staticCardUrls(profile.url).length === 1) throw new DiscoveryError(`${label}: no A2A agent found. ${listed.trim()}`);
  log(`${label}: no static agent card at ${tried.join(', ')}; looking for A2A tools over MCP at ${profile.url}`);
  return { card: {}, binding: { endpoint: { url: profile.url, version: '1.0', transport: 'mcp-tools' } }, tried: listed };
}

/**
 * A local server's connection (docs/design/local-stdio-servers.md): no card, no sign-in and no sites, only
 * the plain-mode client, which starts the server's process for each session. The A2A client is never used.
 */
/** What a local server's placeholders need from the MCP client. */
export interface LocalContext {
  /** The client's workspace folder, for `${workspaceFolder}`. */
  workspaceFolder?: () => Promise<string | undefined>;
}

export function localBridge(profile: Integration, config: Config, env: NodeJS.ProcessEnv = process.env, context: LocalContext = {}): Bridge {
  const run = profile.localRun;
  if (!run) throw new Error(`${profile.name}: no command line for this environment`);
  const endpoint: Endpoint = { url: `stdio:${profile.name}`, version: '1.0' };
  const card: AgentCard = { name: profile.name, ...(profile.description ? { description: profile.description } : {}) };
  const notA2A = (): Promise<never> => Promise.reject(new Error(`${profile.name} is a local MCP server; its own tools are called directly`));
  const client: AgentClient = {
    endpoint,
    sendMessage: notA2A,
    streamMessage: notA2A,
    getTask: notA2A,
    cancelTask: notA2A,
    getExtendedCard: notA2A,
  };
  const plain = new PlainMcpClient(endpoint, undefined, undefined, {
    requestTimeoutMs: config.requestTimeoutMs,
    label: profile.name,
    ...(config.logPayloads ? { logPayloads: true } : {}),
    // A message may carry a tool result at its largest, twice over for its JSON encoding.
    transport: () =>
      new LocalProcessTransport(run, {
        label: profile.name,
        maxMessageBytes: 2 * MAX_TOOL_RESULT_BYTES,
        env,
        ...(context.workspaceFolder ? { workspaceFolder: context.workspaceFolder } : {}),
      }),
    restarts: new RestartPolicy(),
  });
  return {
    profile,
    card,
    endpoint,
    streaming: false,
    quirks: {},
    client,
    plain,
    close: () => plain.close(),
    identify: async () => undefined,
    resolved: async () => ({ card, hasCard: false, streaming: false }),
    knownCard: () => card,
  };
}

export async function connect(
  profile: Integration,
  config: Config,
  fetchFn: FetchFn = fetch,
  env: NodeJS.ProcessEnv = process.env,
  site?: string,
  /** Read the agent card and authorization server metadata again, not from the shared results. */
  reload = false,
  local: LocalContext = {},
): Promise<Bridge> {
  if (profile.local) return localBridge(profile, config, env, local);
  if (site && !profile.sites.includes(site)) throw new Error(`Agent "${profile.name}" has no site ${site}`);
  const { mcpTools } = profile;
  // A named site with its own URL is an MCP server of its own: no card to find.
  const siteUrl = site ? profile.namedSites?.get(site)?.url : undefined;
  const found: FoundAgent = siteUrl ? { card: {} } : await findAgent(profile, site, fetchFn, config.cardTtlMs, reload);
  const { card, cardUrl: publicCardUrl } = found;
  // A per-site endpoint ({site}/{cloudId}) is filled for this site. Over MCP tools, the endpoint is the MCP server.
  const endpoint: Endpoint = siteUrl
    ? { url: siteUrl, version: mcpTools?.version ?? '1.0', transport: 'mcp-tools' as const }
    : mcpTools
    ? { url: await fillEndpoint(mcpTools.url, site, fetchFn, siteIdentityHook(profile.siteIdentity)), version: mcpTools.version, transport: 'mcp-tools' as const }
    : profile.endpoint
      ? { ...profile.endpoint, url: await fillEndpoint(profile.endpoint.url, site, fetchFn, siteIdentityHook(profile.siteIdentity)) }
      : found.binding!.endpoint;
  const overMcp = endpoint.transport === 'mcp-tools';
  if (profile.mcpMode === 'plain' && !overMcp) {
    throw new Error(`${profile.name}: "mcpMode": "plain" needs an MCP server, but the agent card names a JSON-RPC endpoint (${endpoint.url})`);
  }
  // Without names, the MCP client finds the tools itself (a url profile, or a card that does not name them).
  const tools = mcpTools?.tools ?? found.binding?.tools;
  assertSecureUrl(endpoint.url, `${overMcp ? 'MCP server' : 'A2A endpoint'} of "${profile.name}"`);
  // An endpoint from an HTTPS card must be HTTPS too (no cleartext loopback).
  if (!profile.endpoint && publicCardUrl) assertNoDowngrade(endpoint.url, publicCardUrl, `A2A endpoint of "${profile.name}"`);
  // A site the user added takes the agent's credential only on an origin the profile names (checked when it
  // was added; again here, before anything is sent).
  const named = site ? profile.namedSites?.get(site) : undefined;
  if (named?.userAdded && !named.auth && inheritedCredential(profile) && !trustedOrigins(profile).includes(new URL(endpoint.url).origin)) {
    throw new Error(`${profile.name}: site ${site} is not on one of the agent's own origins, so it gets no credential of the agent; refusing it`);
  }
  // A url profile's card may name an endpoint or MCP server on another origin than the url only if the profile
  // lists that origin. Refused here, before any credential is attached to a request.
  if (profile.url && !profile.endpoint && !siteUrl) {
    const endpointOrigin = new URL(endpoint.url).origin;
    const urlOrigin = new URL(profile.url).origin;
    if (endpointOrigin !== urlOrigin && !profile.allowedOrigins?.includes(endpointOrigin)) {
      throw new Error(
        `${profile.name}: the card names ${endpointOrigin} as its endpoint, not the origin of the profile's url (${urlOrigin}); refusing it. ` +
          `If that is intended, add "allowedOrigins": ["${endpointOrigin}"] to the profile.`,
      );
    }
  }
  // Tool calls are request/response: nothing to stream.
  const canStream = !overMcp;
  const streaming = canStream && (profile.streaming ?? card.capabilities?.streaming === true);
  const quirks = resolveQuirks(profile);

  let oauth: OAuthSession | undefined;
  let headers: Record<string, string> | undefined;
  const auth = authFor(profile, site);
  if (auth.type === 'oauth') {
    const hints = oauthHints(card);
    const as =
      auth.authorizationEndpoint && auth.tokenEndpoint
        ? configuredAuthServer(
            {
              authorizationEndpoint: auth.authorizationEndpoint,
              tokenEndpoint: auth.tokenEndpoint,
              issuer: auth.issuer,
              resource: auth.resource,
              scopes: auth.scopes,
            },
            hints,
          )
        : await sharedDiscovery(fetchFn, `as ${JSON.stringify([endpoint.url, hints, auth.scopes ?? null])}`, config.cardTtlMs, () =>
            discoverAuthServer(endpoint.url, hints, fetchFn, auth.scopes), reload,
          );
    if (site) await adoptSavedCredentials(config, profile, site, fetchFn);
    oauth = new OAuthSession(as, {
      store: new AuthStore(credentialsFile(config, profile.name, site)),
      ...(site ? { site } : {}),
      ...(auth.redirectUri ? { redirectUri: auth.redirectUri } : {}),
      endpoint: endpoint.url,
      callbackPort: config.callbackPort,
      loginTimeoutMs: config.loginTimeoutMs,
      authorizeParams: auth.authorizeParams ?? {},
      ...(auth.clientId
        ? {
            staticClient: {
              clientId: auth.clientId,
              ...(auth.clientSecretEnv ? { clientSecret: readSecret(auth.clientSecretEnv, env) } : {}),
            },
          }
        : {}),
      fetchFn,
    });
  } else if (auth.type === 'header') {
    headers = { [auth.name]: readSecret(auth.valueEnv, env) };
  }

  const clientOptions = {
    fetchFn,
    requestTimeoutMs: config.requestTimeoutMs,
    label: site ? `${profile.name}@${site}` : profile.name,
    ...(headers ? { headers } : {}),
    ...(config.logPayloads ? { logPayloads: true } : {}),
  };
  const plain = profile.mcpMode === 'plain';
  const mcpClient = overMcp
    ? new McpToolsClient(endpoint, tools, oauth, { ...clientOptions, ...(found.tried ? { discoveryContext: found.tried } : {}), ...(plain ? { plain } : {}) })
    : undefined;
  const client: AgentClient = mcpClient ?? new A2AClient(endpoint, oauth, { ...clientOptions, quirks });
  // Plain mode lists and calls tools with the SDK's client (see plain-client.ts); `client` is never used to send.
  const plainClient = plain && overMcp ? new PlainMcpClient(endpoint, tools, oauth, clientOptions) : undefined;
  log(
    `${profile.name}${site ? `@${site}` : ''}: ${card.name ?? 'agent'} at ${endpoint.url} (` +
      `${plain ? 'plain MCP' : `A2A ${endpoint.version}${overMcp ? ' over MCP tools' : ''}, ${streaming ? 'streaming' : 'polling'}`}, auth ${auth.type}` +
      `${quirks.streamDeltasWithoutAppend && !overMcp ? ', delta quirk' : ''}` +
      `${profile.url ? (publicCardUrl ? `, card ${publicCardUrl}` : ', found over MCP') : ''})`,
  );

  /**
   * The card to work with, resolved once per connection (lazily, after
   * sign-in) along a fallback chain:
   *   1. the profile's `cardUrl`, fetched publicly (already in `card`);
   *   2. without one, `<endpoint>/.well-known/agent-card.json` with the
   *      agent's credentials (e.g. a Forge apiRoute GET route, which always
   *      needs a token); not over MCP tools;
   *   3. the authenticated extended card (`GetExtendedAgentCard`), when the
   *      card so far advertises it, or when there is no card at all (over
   *      MCP tools: always, from the card tool).
   * Cards from 2 and 3 contribute skills, capabilities and descriptions only:
   * endpoints and security schemes come from the profile or the public card.
   * An HTTP or JSON-RPC error answer means that card does not exist; any
   * other failure (sign-in abandoned or refused, network) is passed on and
   * not cached, so the chain never starts a second sign-in after a failed one.
   */
  let resolving: Promise<AgentCard | undefined> | undefined;
  let fetchedValue: AgentCard | undefined;
  // A JSON-RPC error includes A2A and MCP errors from tools; a failed card tool means no card either.
  const isNoCard = (err: unknown): boolean => err instanceof HttpError || err instanceof JsonRpcError || err instanceof McpProtocolError || err instanceof McpToolError;
  const fetchCards = (): Promise<AgentCard | undefined> => {
    resolving ??= (async () => {
      // Cards from the agent are untrusted: wrong-typed fields are dropped, not trusted.
      const asCard = cardShape;
      let fetched: AgentCard | undefined;
      if (!publicCardUrl && client.getEndpointCard) {
        try {
          fetched = asCard(await client.getEndpointCard());
        } catch (err) {
          if (!isNoCard(err)) throw err;
          log(`${profile.name}: no agent card at ${client.endpointCardUrl} (${errorMessage(err)})`);
        }
      }
      const known = mergeCards(card, fetched);
      const wanted = advertisesExtendedCard(known) || (!publicCardUrl && !fetched && (auth.type !== 'none' || overMcp));
      if (wanted) {
        try {
          const extended = asCard(await client.getExtendedCard());
          // A card found over MCP may confirm its own server (and the A2A version there), never name another.
          if (extended && profile.url && !publicCardUrl) {
            const confirmed = await confirmMcpCard(extended, endpoint.url, { ...(site ? { site } : {}), fetchFn, hook: siteIdentityHook(profile.siteIdentity) });
            if (confirmed.version) endpoint.version = confirmed.version;
            for (const note of confirmed.ignored) log(`${profile.name}: the card from ${endpoint.url} was used for its skills only; ignored ${note}`);
          }
          if (extended) fetched = mergeCards(fetched ?? {}, extended);
        } catch (err) {
          if (!isNoCard(err)) throw err;
          log(`${profile.name}: no extended agent card (${errorMessage(err)})`);
        }
      }
      fetchedValue = fetched;
      return fetched;
    })();
    resolving.catch(() => {
      resolving = undefined;
    });
    return resolving;
  };
  const merged = (fetched: AgentCard | undefined) => {
    const effective = mergeCards(card, fetched);
    return {
      card: effective,
      hasCard: Boolean(publicCardUrl) || fetched !== undefined,
      streaming: canStream && (profile.streaming ?? (fetched ? effective.capabilities?.streaming === true : streaming)),
    };
  };

  const session = oauth;
  const hook = siteIdentityHook(profile.siteIdentity);
  let hinted = false;
  const identify = async (): Promise<SiteIdentity | undefined> => {
    // The hook reads a sign-in only when it comes from its own provider's authorization server,
    // since it may call that provider with the token (Atlassian's /me).
    if (!session || !hook?.acceptsIssuer(session.as.issuer)) {
      if (session && !hinted) {
        hinted = true;
        if (hook) log(`${profile.name}: signs in with ${session.as.issuer}, not the provider of its siteIdentity; sites are labels only`);
        else if (isAtlassianIssuer(session.as.issuer)) {
          log(`${profile.name}: signs in with Atlassian; set "siteIdentity": "atlassian" in its profile to check and show the site of each sign-in`);
        }
      }
      return site ? { host: site } : undefined;
    }
    try {
      return await hook.identify(session, { ...(site ? { host: site } : {}), fetchFn });
    } catch (err) {
      // Wrong site: forget these tokens so the next call signs in afresh.
      if (err instanceof SiteMismatchError) await session.forgetTokens();
      throw err;
    }
  };
  return {
    profile,
    ...(site ? { site } : {}),
    card,
    endpoint,
    streaming,
    quirks,
    ...(oauth ? { oauth } : {}),
    client,
    ...(plainClient ? { plain: plainClient } : {}),
    close: async () => plainClient?.close(),
    identify,
    resolved: async () => merged(await fetchCards()),
    // A card the bridge found itself counts too (list_agents has no cardUrl to fetch for it).
    knownCard: () => (fetchedValue ? mergeCards(card, fetchedValue) : profile.url && publicCardUrl ? card : undefined),
  };
}
