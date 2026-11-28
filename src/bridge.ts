/** Wires one agent profile to card discovery, authentication and an A2A client. */
import { A2AClient, type Quirks } from './a2a.ts';
import { fetchAgentCard, oauthHints, selectEndpoint, type AgentCard, type Endpoint } from './card.ts';
import { credentialsFile, type Config } from './config.ts';
import { assertSecureUrl, type FetchFn } from './http.ts';
import { log } from './log.ts';
import { configuredAuthServer, discoverAuthServer, OAuthSession } from './oauth.ts';
import { readSecret, ROVO_HOST, type AgentProfile } from './profiles.ts';
import { AuthStore } from './store.ts';

export interface Bridge {
  profile: AgentProfile;
  card: AgentCard;
  endpoint: Endpoint;
  /** Whether ask_agent streams (card capability, unless the profile overrides it). */
  streaming: boolean;
  quirks: Quirks;
  /** Present for OAuth agents. */
  oauth?: OAuthSession;
  client: A2AClient;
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
): Promise<Bridge> {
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
    oauth = new OAuthSession(as, {
      store: new AuthStore(credentialsFile(config, profile.name)),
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
    label: profile.name,
    ...(headers ? { headers } : {}),
  });
  log(
    `${profile.name}: ${card.name ?? 'agent'} at ${endpoint.url} (A2A ${endpoint.version}, ` +
      `${streaming ? 'streaming' : 'polling'}, auth ${auth.type}${quirks.streamDeltasWithoutAppend ? ', delta quirk' : ''})`,
  );
  return { profile, card, endpoint, streaming, quirks, ...(oauth ? { oauth } : {}), client };
}
