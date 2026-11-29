/**
 * A minimal OAuth 2.1 authorization server for end-to-end tests: RFC 8414
 * metadata, RFC 7591 dynamic client registration, an auto-approving
 * authorization endpoint (PKCE S256, `state`, RFC 9207 `iss`), and a token
 * endpoint that checks PKCE and rotates refresh tokens.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

interface Client {
  redirectUris: string[];
}
interface Grant {
  clientId: string;
  redirectUri: string;
  challenge: string;
  resource: string | null;
}

export interface MockAuthServer {
  issuer: string;
  /** Whether an access token is currently valid. */
  isValid(token: string): boolean;
  /** Invalidates every access token (as if they expired early). */
  expireAccessTokens(): void;
  /** Invalidates every access and refresh token (as if access was revoked). */
  revokeAll(): void;
  counts: { registrations: number; authorizations: number; codeExchanges: number; refreshes: number; refreshReuse: number };
  close(): Promise<void>;
}

const id = (): string => randomBytes(16).toString('base64url');
const sha256 = (s: string): string => createHash('sha256').update(s).digest('base64url');

async function body(req: IncomingMessage): Promise<string> {
  let text = '';
  for await (const chunk of req) text += String(chunk);
  return text;
}

export async function startMockAuthServer(): Promise<MockAuthServer> {
  const clients = new Map<string, Client>();
  const codes = new Map<string, Grant>();
  const accessTokens = new Set<string>();
  const refreshTokens = new Map<string, string>(); // refresh token -> client id
  const usedRefreshTokens = new Set<string>();
  const counts = { registrations: 0, authorizations: 0, codeExchanges: 0, refreshes: 0, refreshReuse: 0 };

  const server: Server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const json = (res: import('node:http').ServerResponse, status: number, value: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(value));
  };
  const issueTokens = (clientId: string) => {
    const access = id();
    const refresh = id();
    accessTokens.add(access);
    refreshTokens.set(refresh, clientId);
    return { access_token: access, token_type: 'Bearer', expires_in: 3600, refresh_token: refresh, scope: 'agent' };
  };

  server.on('request', (req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', issuer);
      if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
        json(res, 200, {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          registration_endpoint: `${issuer}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          authorization_response_iss_parameter_supported: true,
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/register') {
        const meta = JSON.parse(await body(req)) as { redirect_uris?: string[]; token_endpoint_auth_method?: string };
        if (!meta.redirect_uris?.length || meta.token_endpoint_auth_method !== 'none') {
          json(res, 400, { error: 'invalid_client_metadata' });
          return;
        }
        const clientId = id();
        clients.set(clientId, { redirectUris: meta.redirect_uris });
        counts.registrations++;
        json(res, 201, { client_id: clientId, redirect_uris: meta.redirect_uris, token_endpoint_auth_method: 'none' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/authorize') {
        const p = url.searchParams;
        const client = clients.get(p.get('client_id') ?? '');
        const redirectUri = p.get('redirect_uri') ?? '';
        if (!client || !client.redirectUris.includes(redirectUri)) {
          res.writeHead(400).end('unknown client or redirect_uri');
          return;
        }
        const back = new URL(redirectUri);
        back.searchParams.set('state', p.get('state') ?? '');
        back.searchParams.set('iss', issuer);
        if (p.get('response_type') !== 'code' || p.get('code_challenge_method') !== 'S256' || !p.get('code_challenge')) {
          back.searchParams.set('error', 'invalid_request');
        } else {
          const code = id();
          codes.set(code, { clientId: p.get('client_id')!, redirectUri, challenge: p.get('code_challenge')!, resource: p.get('resource') });
          counts.authorizations++;
          back.searchParams.set('code', code);
        }
        res.writeHead(302, { location: back.toString() }).end();
        return;
      }
      if (req.method === 'POST' && url.pathname === '/token') {
        const p = new URLSearchParams(await body(req));
        if (p.get('grant_type') === 'authorization_code') {
          const grant = codes.get(p.get('code') ?? '');
          codes.delete(p.get('code') ?? '');
          const ok =
            grant &&
            grant.clientId === p.get('client_id') &&
            grant.redirectUri === p.get('redirect_uri') &&
            sha256(p.get('code_verifier') ?? '') === grant.challenge;
          if (!ok) {
            json(res, 400, { error: 'invalid_grant' });
            return;
          }
          counts.codeExchanges++;
          json(res, 200, issueTokens(grant.clientId));
          return;
        }
        if (p.get('grant_type') === 'refresh_token') {
          const token = p.get('refresh_token') ?? '';
          const clientId = refreshTokens.get(token);
          if (usedRefreshTokens.has(token)) counts.refreshReuse++;
          if (!clientId || clientId !== p.get('client_id')) {
            json(res, 400, { error: 'invalid_grant' });
            return;
          }
          // Rotation: a refresh token works once.
          refreshTokens.delete(token);
          usedRefreshTokens.add(token);
          counts.refreshes++;
          json(res, 200, issueTokens(clientId));
          return;
        }
        json(res, 400, { error: 'unsupported_grant_type' });
        return;
      }
      res.writeHead(404).end();
    })().catch(() => res.writeHead(500).end());
  });

  return {
    issuer,
    isValid: (token) => accessTokens.has(token),
    expireAccessTokens: () => accessTokens.clear(),
    revokeAll: () => {
      accessTokens.clear();
      refreshTokens.clear();
    },
    counts,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
