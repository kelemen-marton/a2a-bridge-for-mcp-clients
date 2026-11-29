/** Wires card discovery, OAuth and the A2A client together. */
import { A2AClient } from './a2a.ts';
import { fetchAgentCard, oauthHints, selectEndpoint, type AgentCard, type Endpoint } from './card.ts';
import type { Config } from './config.ts';
import { assertSecureUrl, type FetchFn } from './http.ts';
import { log } from './log.ts';
import { discoverAuthServer, OAuthSession } from './oauth.ts';
import { AuthStore } from './store.ts';

export interface Bridge {
  card: AgentCard;
  endpoint: Endpoint;
  /** Whether the card advertises streaming; ask_rovo prefers it when available. */
  streaming: boolean;
  oauth: OAuthSession;
  client: A2AClient;
}

export async function connect(config: Config, fetchFn: FetchFn = fetch): Promise<Bridge> {
  const card = await fetchAgentCard(config.cardUrl, fetchFn);
  const endpoint = selectEndpoint(card);
  assertSecureUrl(endpoint.url, 'A2A endpoint');
  const streaming = card.capabilities?.streaming === true;
  log(`Using ${card.name ?? 'agent'} at ${endpoint.url} (A2A ${endpoint.version}, ${streaming ? 'streaming' : 'polling'})`);

  const as = await discoverAuthServer(endpoint.url, oauthHints(card), fetchFn, config.scopes);
  const oauth = new OAuthSession(as, {
    store: new AuthStore(config.storeFile),
    endpoint: endpoint.url,
    callbackPort: config.callbackPort,
    loginTimeoutMs: config.loginTimeoutMs,
    fetchFn,
  });
  const client = new A2AClient(endpoint, oauth, { fetchFn, requestTimeoutMs: config.requestTimeoutMs });
  return { card, endpoint, streaming, oauth, client };
}
