/** Wires one agent profile (and site) to card discovery, authentication and an A2A client. */
import { readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { A2AClient, type Quirks } from './a2a.ts';
import { fetchAgentCard, oauthHints, selectEndpoint, type AgentCard, type Endpoint } from './card.ts';
import { credentialsFile, type Config } from './config.ts';
import { assertSecureUrl, errorMessage, type FetchFn } from './http.ts';
import { log } from './log.ts';
import { configuredAuthServer, discoverAuthServer, OAuthSession } from './oauth.ts';
import { readSecret, ROVO_HOST, type AgentProfile, type Profiles } from './profiles.ts';
import { atlassianTokenSites, identifySite, lookupCloudId, normaliseSite, SiteMismatchError, type SiteIdentity } from './sites.ts';
import { AuthStore } from './store.ts';

export interface Bridge {
  profile: AgentProfile;
  /** The configured site this bridge signs in to, if the profile lists sites. */
  site?: string;
  card: AgentCard;
  endpoint: Endpoint;
  /** Whether ask_agent streams (card capability, unless the profile overrides it). */
  streaming: boolean;
  quirks: Quirks;
  /** Present for OAuth agents. */
  oauth?: OAuthSession;
  client: A2AClient;
  /**
   * Which site the current sign-in belongs to (may sign in first). Throws when
   * it is not the configured site, after dropping the wrong tokens.
   */
  identify(): Promise<SiteIdentity | undefined>;
}

/**
 * Sites an agent has a saved sign-in for: `<agent>@<host>.json` files with
 * tokens, plus the single sign-in's site once its host is known. Signing in
 * with `login --site` is therefore all it takes to add a site.
 */
export async function savedSites(config: Config, agent: string): Promise<string[]> {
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
    if (saved?.tokens) hosts.push(host);
  }
  const single = await new AuthStore(credentialsFile(config, agent)).load().catch(() => undefined);
  const host = single?.tokens ? single.site?.host : undefined;
  if (host && !hosts.includes(host)) hosts.push(host);
  return hosts.sort();
}

/** Adds each agent's saved sites to its configured ones (configured first). Sites are only ever added. */
export async function addSavedSites(config: Config, profiles: Profiles | Iterable<AgentProfile>): Promise<void> {
  const list = 'agents' in profiles ? profiles.agents.values() : profiles;
  for (const profile of list) {
    for (const host of await savedSites(config, profile.name)) {
      if (!profile.sites.includes(host)) profile.sites.push(host);
    }
  }
}

/**
 * Adding `sites` to a profile moves its sign-in to a per-site file. Reuse the
 * old single-site credentials when they belong to that site, instead of
 * asking the user to sign in again.
 */
async function adoptSingleSiteCredentials(config: Config, profile: AgentProfile, site: string, fetchFn: FetchFn): Promise<void> {
  const target = new AuthStore(credentialsFile(config, profile.name, site));
  if (await target.load()) return;
  const legacy = new AuthStore(credentialsFile(config, profile.name));
  const saved = await legacy.load();
  if (!saved?.tokens) return;
  try {
    const belongs =
      saved.site?.host === site ||
      (atlassianTokenSites(saved.tokens.accessToken)?.cloudIds.includes(await lookupCloudId(site, fetchFn)) ?? false);
    if (!belongs) return;
    await rename(legacy.file, target.file);
    log(`${profile.name}: moved the existing sign-in to ${target.file}`);
  } catch (err) {
    log(`${profile.name}: could not reuse the existing sign-in for ${site}: ${errorMessage(err)}`);
  }
}

/** Quirks from the profile; the Rovo delta quirk is also implied by Rovo's host. */
export function resolveQuirks(profile: AgentProfile, endpoint: Endpoint): Quirks {
  return {
    streamDeltasWithoutAppend:
      profile.quirks.streamDeltasWithoutAppend ?? new URL(endpoint.url).hostname === ROVO_HOST,
  };
}

export async function connect(
  profile: AgentProfile,
  config: Config,
  fetchFn: FetchFn = fetch,
  env: NodeJS.ProcessEnv = process.env,
  site?: string,
): Promise<Bridge> {
  if (site && !profile.sites.includes(site)) throw new Error(`Agent "${profile.name}" has no site ${site}`);
  const card: AgentCard = profile.cardUrl ? await fetchAgentCard(profile.cardUrl, fetchFn) : {};
  const endpoint = profile.endpoint ?? selectEndpoint(card);
  assertSecureUrl(endpoint.url, `A2A endpoint of "${profile.name}"`);
  const streaming = profile.streaming ?? card.capabilities?.streaming === true;
  const quirks = resolveQuirks(profile, endpoint);

  let oauth: OAuthSession | undefined;
  let headers: Record<string, string> | undefined;
  const { auth } = profile;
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
        : await discoverAuthServer(endpoint.url, hints, fetchFn, auth.scopes);
    if (site) await adoptSingleSiteCredentials(config, profile, site, fetchFn);
    oauth = new OAuthSession(as, {
      store: new AuthStore(credentialsFile(config, profile.name, site)),
      ...(site ? { site } : {}),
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

  const client = new A2AClient(endpoint, oauth, {
    fetchFn,
    requestTimeoutMs: config.requestTimeoutMs,
    quirks,
    label: site ? `${profile.name}@${site}` : profile.name,
    ...(headers ? { headers } : {}),
  });
  log(
    `${profile.name}${site ? `@${site}` : ''}: ${card.name ?? 'agent'} at ${endpoint.url} (A2A ${endpoint.version}, ` +
      `${streaming ? 'streaming' : 'polling'}, auth ${auth.type}${quirks.streamDeltasWithoutAppend ? ', delta quirk' : ''})`,
  );

  const session = oauth;
  const identify = async (): Promise<SiteIdentity | undefined> => {
    if (!session) return site ? { host: site } : undefined;
    try {
      return await identifySite(session, { ...(site ? { host: site } : {}), fetchFn });
    } catch (err) {
      // Wrong site: forget these tokens so the next call signs in afresh.
      if (err instanceof SiteMismatchError) await session.forgetTokens();
      throw err;
    }
  };
  return { profile, ...(site ? { site } : {}), card, endpoint, streaming, quirks, ...(oauth ? { oauth } : {}), client, identify };
}
