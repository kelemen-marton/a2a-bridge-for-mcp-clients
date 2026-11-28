/**
 * OAuth 2.0 for the Rovo A2A gateway: RFC 9728 / RFC 8414 discovery, RFC 7591
 * dynamic client registration, authorization code + PKCE (S256) through a
 * loopback redirect, and refresh-token renewal.
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CardOAuthHints } from './card.ts';
import { errorMessage, getJson, postForm, postJson, type FetchFn } from './http.ts';
import { log } from './log.ts';
import type { AuthStore, ClientRegistration, StoredAuth, TokenSet } from './store.ts';

/** `full_access:chat:rovo` is required; the others give us a refresh token and the user identity. */
export const DEFAULT_SCOPES = ['read:me', 'offline_access', 'full_access:chat:rovo'];

const CLIENT_NAME = 'Atlassian Rovo A2A bridge (MCP)';

// ---------------------------------------------------------------- PKCE (RFC 7636)

export interface Pkce {
  verifier: string;
  challenge: string;
  method: 'S256';
}

export function codeChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

export function createPkce(): Pkce {
  // 32 random bytes -> 43 base64url characters, the minimum verifier length.
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: codeChallenge(verifier), method: 'S256' };
}

export function randomState(): string {
  return randomBytes(16).toString('base64url');
}

// ---------------------------------------------------------------- Discovery

const trimPath = (url: URL): string => (url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, ''));

/** RFC 9728 §3.1: the well-known segment goes between the host and the resource path. */
export function protectedResourceMetadataUrl(resource: string): string {
  const url = new URL(resource);
  return `${url.origin}/.well-known/oauth-protected-resource${trimPath(url)}`;
}

/** RFC 8414 §3.1 location first, then the "appended" and OIDC variants some servers use instead. */
export function authServerMetadataUrls(issuer: string): string[] {
  const url = new URL(issuer);
  const path = trimPath(url);
  const urls = [
    `${url.origin}/.well-known/oauth-authorization-server${path}`,
    `${url.origin}${path}/.well-known/oauth-authorization-server`,
    `${url.origin}${path}/.well-known/openid-configuration`,
  ];
  return [...new Set(urls)];
}

interface ProtectedResourceMetadata {
  resource?: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
}

interface AuthServerMetadata {
  issuer?: string;
  authorization_endpoint?: string;
  token_endpoint?: string;
  registration_endpoint?: string;
  code_challenge_methods_supported?: string[];
}

export interface AuthServer {
  /** Key under which the client registration is stored. */
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  /** RFC 8707 resource indicator, when the protected resource names one. */
  resource?: string;
  scopes: string[];
}

async function firstJson<T>(urls: string[], fetchFn: FetchFn): Promise<T | undefined> {
  for (const url of urls) {
    try {
      return await getJson<T>(url, fetchFn);
    } catch (err) {
      log(`Discovery: ${url} unavailable (${errorMessage(err)})`);
    }
  }
  return undefined;
}

/**
 * Resolves the authorization server for an A2A endpoint. Standard discovery is
 * preferred; anything it does not yield is filled in from the Agent Card.
 */
export async function discoverAuthServer(
  endpointUrl: string,
  hints: CardOAuthHints,
  fetchFn: FetchFn = fetch,
  scopeOverride?: string[],
): Promise<AuthServer> {
  const prm = await firstJson<ProtectedResourceMetadata>([protectedResourceMetadataUrl(endpointUrl)], fetchFn);
  const issuer = prm?.authorization_servers?.[0];
  const meta = issuer ? await firstJson<AuthServerMetadata>(authServerMetadataUrls(issuer), fetchFn) : undefined;

  if (meta?.code_challenge_methods_supported && !meta.code_challenge_methods_supported.includes('S256')) {
    throw new Error('Authorization server does not support PKCE S256');
  }

  const authorizationEndpoint = meta?.authorization_endpoint ?? hints.authorizationEndpoint;
  const tokenEndpoint = meta?.token_endpoint ?? hints.tokenEndpoint;
  if (!authorizationEndpoint || !tokenEndpoint) {
    throw new Error('Could not discover OAuth endpoints from protected-resource metadata or the agent card');
  }

  const scopes = scopeOverride?.length
    ? scopeOverride
    : hints.scopes.length
      ? hints.scopes
      : prm?.scopes_supported?.length
        ? prm.scopes_supported
        : DEFAULT_SCOPES;

  return {
    issuer: meta?.issuer ?? issuer ?? new URL(authorizationEndpoint).origin,
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint: meta?.registration_endpoint ?? hints.registrationEndpoint,
    resource: prm?.resource,
    scopes,
  };
}

// ---------------------------------------------------------------- Authorization request

export function buildAuthorizeUrl(
  as: AuthServer,
  client: ClientRegistration,
  pkce: Pkce,
  state: string,
): string {
  const url = new URL(as.authorizationEndpoint);
  const params: Record<string, string | undefined> = {
    response_type: 'code',
    client_id: client.clientId,
    redirect_uri: client.redirectUri,
    scope: as.scopes.join(' '),
    state,
    code_challenge: pkce.challenge,
    code_challenge_method: pkce.method,
    resource: as.resource,
    prompt: 'consent',
  };
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return url.toString();
}

// ---------------------------------------------------------------- Tokens

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

/** Converts a token endpoint response, keeping the previous refresh token if the server did not rotate it. */
export function toTokenSet(resp: TokenResponse, now = Date.now(), previousRefreshToken?: string): TokenSet {
  if (!resp.access_token) {
    throw new Error(`Token endpoint returned no access_token${resp.error ? ` (${resp.error})` : ''}`);
  }
  return {
    accessToken: resp.access_token,
    refreshToken: resp.refresh_token ?? previousRefreshToken,
    expiresAt: typeof resp.expires_in === 'number' ? now + resp.expires_in * 1000 : undefined,
    scope: resp.scope,
  };
}

/** Treats tokens as expired a minute early so a request never races the deadline. */
export function isExpired(tokens: TokenSet, now = Date.now(), skewMs = 60_000): boolean {
  return tokens.expiresAt !== undefined && tokens.expiresAt - skewMs <= now;
}

// ---------------------------------------------------------------- Loopback redirect

interface Callback {
  redirectUri: string;
  code: Promise<string>;
  close(): void;
}

const callbackPage = (title: string, detail: string): string =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
  `<body style="font-family:system-ui;margin:3rem"><h1>${title}</h1><p>${detail}</p></body>`;

/** Listens on 127.0.0.1 for the authorization redirect carrying `expectedState`. */
export async function startCallbackServer(port: number, expectedState: string, timeoutMs: number): Promise<Callback> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;

  let settle: (err: Error | undefined, code?: string) => void = () => {};
  const code = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => settle(new Error('Timed out waiting for the browser sign-in')), timeoutMs);
    let settled = false;
    settle = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.close();
      server.closeAllConnections();
      if (err) reject(err);
      else resolve(value ?? '');
    };
  });
  // Callers may never await `code` if they bail out early; don't let that become an unhandled rejection.
  code.catch(() => {});

  server.on('request', (req, res) => {
    const url = new URL(req.url ?? '/', redirectUri);
    if (url.pathname !== '/callback' || url.searchParams.get('state') !== expectedState) {
      res.writeHead(404).end();
      return;
    }
    const error = url.searchParams.get('error');
    const authCode = url.searchParams.get('code');
    const ok = !error && authCode;
    res
      .writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8', connection: 'close' })
      .end(
        ok
          ? callbackPage('Signed in to Rovo', 'You can close this tab and return to your MCP client.')
          : callbackPage('Sign-in failed', 'Check the terminal running the bridge for details.'),
      );
    if (ok) settle(undefined, authCode);
    else settle(new Error(`Authorization failed: ${error ?? 'no code'} ${url.searchParams.get('error_description') ?? ''}`.trim()));
  });

  return { redirectUri, code, close: () => settle(new Error('Sign-in aborted')) };
}

export function openBrowser(url: string): void {
  const [command, args]: [string, string[]] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.on('error', () => log('Could not open a browser; open the URL above manually.'));
    child.unref();
  } catch {
    log('Could not open a browser; open the URL above manually.');
  }
}

// ---------------------------------------------------------------- Session

export interface OAuthSessionOptions {
  store: AuthStore;
  callbackPort: number;
  loginTimeoutMs: number;
  fetchFn?: FetchFn;
  openBrowser?: (url: string) => void;
}

/** Hands out access tokens, refreshing or running the browser sign-in as needed. */
export class OAuthSession {
  readonly as: AuthServer;
  readonly #opts: Required<OAuthSessionOptions>;
  #renewal: Promise<TokenSet> | undefined;

  constructor(as: AuthServer, opts: OAuthSessionOptions) {
    this.as = as;
    this.#opts = { fetchFn: fetch, openBrowser, ...opts };
  }

  async accessToken(): Promise<string> {
    const tokens = (await this.#load())?.tokens;
    if (tokens && !isExpired(tokens)) return tokens.accessToken;
    return (await this.renew()).accessToken;
  }

  /** Refreshes the token (or signs in again); concurrent callers share one renewal. */
  renew(): Promise<TokenSet> {
    this.#renewal ??= this.#refreshOrLogin().finally(() => {
      this.#renewal = undefined;
    });
    return this.#renewal;
  }

  /** Interactive sign-in: registers a client if needed, then runs the PKCE browser flow. */
  async login(): Promise<TokenSet> {
    const state = randomState();
    const callback = await startCallbackServer(this.#opts.callbackPort, state, this.#opts.loginTimeoutMs);
    try {
      const saved = await this.#load();
      const client =
        saved?.client.redirectUri === callback.redirectUri
          ? saved.client
          : await this.#register(callback.redirectUri);
      if (client !== saved?.client) await this.#save({ issuer: this.as.issuer, client });

      const pkce = createPkce();
      const url = buildAuthorizeUrl(this.as, client, pkce, state);
      log(`Sign in to Atlassian to allow Rovo access (opening your browser):\n  ${url}`);
      this.#opts.openBrowser(url);

      const code = await callback.code;
      const tokens = await this.#token(client, {
        grant_type: 'authorization_code',
        code,
        redirect_uri: client.redirectUri,
        code_verifier: pkce.verifier,
      });
      await this.#save({ issuer: this.as.issuer, client, tokens });
      log('Signed in.');
      return tokens;
    } finally {
      callback.close();
    }
  }

  async #refreshOrLogin(): Promise<TokenSet> {
    const saved = await this.#load();
    const refreshToken = saved?.tokens?.refreshToken;
    if (saved && refreshToken) {
      try {
        const tokens = await this.#token(saved.client, { grant_type: 'refresh_token', refresh_token: refreshToken }, refreshToken);
        await this.#save({ ...saved, tokens });
        return tokens;
      } catch (err) {
        log(`Token refresh failed, signing in again: ${errorMessage(err)}`);
      }
    }
    return this.login();
  }

  async #register(redirectUri: string): Promise<ClientRegistration> {
    if (!this.as.registrationEndpoint) {
      throw new Error('The authorization server does not advertise a dynamic client registration endpoint');
    }
    const resp = await postJson<{ client_id?: string; client_secret?: string }>(
      this.as.registrationEndpoint,
      {
        client_name: CLIENT_NAME,
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: this.as.scopes.join(' '),
      },
      this.#opts.fetchFn,
    );
    if (!resp.client_id) throw new Error('Dynamic client registration returned no client_id');
    log(`Registered OAuth client ${resp.client_id}`);
    return { clientId: resp.client_id, clientSecret: resp.client_secret, redirectUri };
  }

  async #token(client: ClientRegistration, params: Record<string, string>, previousRefreshToken?: string): Promise<TokenSet> {
    const body = new URLSearchParams({ ...params, client_id: client.clientId });
    if (client.clientSecret) body.set('client_secret', client.clientSecret);
    const resp = await postForm<TokenResponse>(this.as.tokenEndpoint, body, this.#opts.fetchFn);
    return toTokenSet(resp, Date.now(), previousRefreshToken);
  }

  async #load(): Promise<StoredAuth | undefined> {
    const saved = await this.#opts.store.load();
    return saved?.issuer === this.as.issuer ? saved : undefined;
  }

  #save(auth: StoredAuth): Promise<void> {
    return this.#opts.store.save(auth);
  }
}
