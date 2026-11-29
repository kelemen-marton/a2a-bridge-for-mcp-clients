/**
 * Sites: separate sign-ins to the same agent, one per site or tenant. For
 * Atlassian (Rovo) each sign-in is bound to the site chosen on the consent
 * screen, so the bridge reads the site from the token, checks it against the
 * configured site, and shows it with every answer.
 *
 * Nothing here sends a token anywhere: the token's claims are read locally,
 * and a site's cloud id comes from Atlassian's public `/_edge/tenant_info`.
 */
import { getJson, HttpError, type FetchFn } from './http.ts';

const ATLASSIAN_ISSUER = 'https://auth.atlassian.com';
const ATLASSIAN_SUFFIX = '.atlassian.net';
/** `ari:cloud:jira::site/<cloudId>` and the same for confluence, rovo, ... */
const SITE_ARI = /^ari:cloud:[a-z-]+::site\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** What the bridge knows about the site a sign-in belongs to; stored next to its tokens. */
export interface SiteIdentity {
  /** Hostname, e.g. `abc.atlassian.net`; known when configured or confirmed at login. */
  host?: string;
  /** Atlassian cloud id of the site. */
  cloudId?: string;
  /** Atlassian organization id. */
  orgId?: string;
}

/**
 * Normalises a site as typed by people or models: `https://ABC.atlassian.net/wiki`,
 * `abc.atlassian.net` and `abc` all become `abc.atlassian.net`. Returns
 * undefined for anything that is not a hostname.
 */
export function normaliseSite(input: string): string | undefined {
  let host = input.trim().toLowerCase();
  if (!host) return undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(host)) {
    try {
      host = new URL(host).hostname;
    } catch {
      return undefined;
    }
  } else {
    host = host.split(/[/?#]/, 1)[0]!.replace(/:\d+$/, '');
  }
  host = host.replace(/\.$/, '');
  if (/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(host)) host += ATLASSIAN_SUFFIX;
  return HOSTNAME.test(host) ? host : undefined;
}

/** The configured site an input refers to, if any. */
export function matchSite(input: string, sites: readonly string[]): string | undefined {
  const host = normaliseSite(input);
  return host && sites.includes(host) ? host : undefined;
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Configured sites whose hostname appears in free text, e.g. "Ask Rovo on abc.atlassian.net …". */
export function sitesMentioned(text: string, sites: readonly string[]): string[] {
  return sites.filter((site) => new RegExp(`(^|[^a-z0-9.-])${escapeRegExp(site)}($|[^a-z0-9-])`, 'i').test(text));
}

function jwtClaims(token: string): Record<string, unknown> | undefined {
  const parts = token.split('.');
  if (parts.length !== 3) return undefined;
  try {
    const claims: unknown = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
    return typeof claims === 'object' && claims !== null && !Array.isArray(claims) ? (claims as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The sites and organization an Atlassian access token is for, read from its
 * claims (`aud` site ARIs and the `orgId` claim). Undefined for tokens that
 * are not Atlassian JWTs; access tokens are otherwise treated as opaque.
 */
export function atlassianTokenSites(token: string): { cloudIds: string[]; orgId?: string } | undefined {
  const claims = jwtClaims(token);
  if (!claims || claims['iss'] !== ATLASSIAN_ISSUER) return undefined;
  const aud = Array.isArray(claims['aud']) ? claims['aud'] : [claims['aud']];
  const cloudIds = [...new Set(aud.flatMap((a) => (typeof a === 'string' ? (SITE_ARI.exec(a)?.[1] ?? []) : [])))];
  const orgId = claims['https://atlassian.com/orgId'];
  return { cloudIds, ...(typeof orgId === 'string' && orgId ? { orgId } : {}) };
}

/** The cloud id of an Atlassian site, from its public tenant_info. */
export async function lookupCloudId(host: string, fetchFn: FetchFn = fetch): Promise<string> {
  let info: { cloudId?: unknown };
  try {
    info = await getJson<{ cloudId?: unknown }>(`https://${host}/_edge/tenant_info`, fetchFn);
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) throw new Error(`${host} is not an Atlassian Cloud site`);
    throw err;
  }
  if (typeof info.cloudId !== 'string' || !info.cloudId) throw new Error(`${host} did not report a cloud id`);
  return info.cloudId;
}

/** Whether an authorization server is Atlassian's, whose sign-ins are bound to one site. */
export function isAtlassianIssuer(issuer: string): boolean {
  try {
    return new URL(issuer).hostname === new URL(ATLASSIAN_ISSUER).hostname;
  } catch {
    return false;
  }
}

export class SiteMismatchError extends Error {
  constructor(expected: string, actual: SiteIdentity) {
    super(
      `The sign-in is for another Atlassian site (${describeSite(actual)}), not ${expected}. ` +
        `Sign in again and choose ${expected} on the consent screen.`,
    );
    this.name = 'SiteMismatchError';
  }
}

/** "abc.atlassian.net" or "cloud id …" for messages. */
export function describeSite(site: SiteIdentity): string {
  return site.host ?? (site.cloudId ? `cloud id ${site.cloudId}` : 'unknown site');
}

/** The part of a sign-in `identifySite` needs: its current token and the stored identity. */
export interface SiteStore {
  accessToken(): Promise<string>;
  storedSite(): Promise<SiteIdentity | undefined>;
  saveSite(site: SiteIdentity): Promise<void>;
}

/**
 * Works out (and stores) which site a sign-in belongs to. With a configured
 * `host`, the token must be for that site, or SiteMismatchError is thrown.
 * Non-Atlassian tokens only carry the configured host as a label.
 */
export async function identifySite(
  sign: SiteStore,
  { host, fetchFn = fetch }: { host?: string; fetchFn?: FetchFn } = {},
): Promise<SiteIdentity | undefined> {
  const token = await sign.accessToken();
  const claims = atlassianTokenSites(token);
  if (!claims || !claims.cloudIds.length) return host ? { host } : undefined;

  const stored = await sign.storedSite();
  const storedValid = stored?.cloudId !== undefined && claims.cloudIds.includes(stored.cloudId);
  if (storedValid && (!host || stored.host === host)) return stored;

  let site: SiteIdentity;
  if (host) {
    const cloudId = await lookupCloudId(host, fetchFn);
    if (!claims.cloudIds.includes(cloudId)) {
      throw new SiteMismatchError(host, { cloudId: claims.cloudIds[0]!, ...(claims.orgId ? { orgId: claims.orgId } : {}) });
    }
    site = { host, cloudId };
  } else {
    site = { cloudId: claims.cloudIds[0]! };
  }
  if (claims.orgId) site.orgId = claims.orgId;
  await sign.saveSite(site);
  return site;
}

/** Records a site named at login (no configured site) after checking it against the token. */
export async function confirmSite(sign: SiteStore, host: string, fetchFn: FetchFn = fetch): Promise<SiteIdentity> {
  const claims = atlassianTokenSites(await sign.accessToken());
  if (!claims?.cloudIds.length) throw new Error('This sign-in does not name an Atlassian site');
  const cloudId = await lookupCloudId(host, fetchFn);
  if (!claims.cloudIds.includes(cloudId)) throw new SiteMismatchError(host, { cloudId: claims.cloudIds[0]! });
  const site: SiteIdentity = { host, cloudId, ...(claims.orgId ? { orgId: claims.orgId } : {}) };
  await sign.saveSite(site);
  return site;
}
