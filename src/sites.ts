/**
 * Sites: separate sign-ins to the same agent, one per site or tenant. For most
 * agents a site is a label for its sign-in. A profile can name a site identity
 * hook (`siteIdentity`) for sign-ins that are bound to one site, which then
 * expands bare site names, fills site placeholders besides `{site}`, and reads
 * and checks the site a sign-in belongs to. The one hook is `atlassian` (the
 * Rovo preset sets it).
 *
 * Atlassian: each sign-in is bound to the site chosen on the consent screen,
 * so the bridge reads the site from the token, checks it against the
 * configured site, and shows it with every answer. The token's claims are read
 * locally, and a site's cloud id comes from Atlassian's public
 * `/_edge/tenant_info`. The only call that carries the token is Atlassian's own
 * `/me` (scope `read:me`), once per sign-in, for the account's display name.
 */
import { getJson, HttpError, parseJson, readTextLimited, type FetchFn } from './http.ts';
import { log } from './log.ts';

const ATLASSIAN_ISSUER = 'https://auth.atlassian.com';
/** Atlassian's profile endpoint for the signed-in user (scope `read:me`). */
const ATLASSIAN_ME = 'https://api.atlassian.com/me';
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
  /** The signed-in account (Atlassian account id, the token's `sub`). */
  accountId?: string;
  /** Its display name, from Atlassian's `/me`. */
  accountName?: string;
}

/**
 * An IPv4 address written as labels of a name, with dots or dashes (`10.0.0.1.nip.io`,
 * `10-0-0-1.sslip.io`): wildcard DNS services resolve these to the address itself.
 */
const IPV4_IN_NAME = /(^|[.-])\d{1,3}[.-]\d{1,3}[.-]\d{1,3}[.-]\d{1,3}($|[.-])/;
/**
 * Wildcard DNS services, refused whatever the name: besides dotted and dashed addresses they resolve hex
 * (`0a000001.nip.io`) and IPv6 (`--1.sslip.io`) forms, and some answer 127.0.0.1 for every name (`lvh.me`).
 */
const WILDCARD_DNS = /(^|\.)(nip\.io|sslip\.io|xip\.io|traefik\.me|localtest\.me|lvh\.me|vcap\.me|localho\.st|lacolhost\.com)$/;

/**
 * Normalises a site as typed by people or models: `https://ABC.atlassian.net/wiki`
 * and `abc.atlassian.net` both become `abc.atlassian.net`, and with the
 * Atlassian hook, so does `abc`. Returns undefined for anything that is not a
 * public hostname.
 */
export function normaliseSite(input: string, hook?: SiteIdentityHook): string | undefined {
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
  if (hook && /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(host)) host = hook.expand(host);
  // Sites are public names: no IP literals or local-only names (lookups must not reach the local network).
  if (/\.\d+$/.test(host) || IPV4_IN_NAME.test(host) || WILDCARD_DNS.test(host) || /(^|\.)(localhost|local|internal|localdomain|home\.arpa)$/.test(host)) return undefined;
  return HOSTNAME.test(host) ? host : undefined;
}

/**
 * Warnings for profiles that sign in with Atlassian but lack `"siteIdentity": "atlassian"`: since 0.3.0
 * their sign-ins are not checked against their site. Names the fix in each message.
 */
export function missingSiteIdentity(
  profiles: Iterable<{ name: string; siteIdentity?: SiteIdentityKind; auth: { type: string; authorizationEndpoint?: string } }>,
): string[] {
  const warnings: string[] = [];
  for (const profile of profiles) {
    const { auth } = profile;
    if (profile.siteIdentity || auth.type !== 'oauth' || !auth.authorizationEndpoint) continue;
    if (!isAtlassianIssuer(auth.authorizationEndpoint)) continue;
    warnings.push(
      `WARNING: ${profile.name} signs in with Atlassian but has no "siteIdentity". Its sign-ins are not checked against ` +
        `their site, and sites are labels only. To keep the checks, add "siteIdentity": "atlassian" to its profile.`,
    );
  }
  return warnings;
}

/** Atlassian Cloud's own site domain; other hosts are custom domains or not Atlassian. */
export const isAtlassianNetSite = (host: string): boolean => host.endsWith(ATLASSIAN_SUFFIX);

/** The configured site an input refers to, if any. */
export function matchSite(input: string, sites: readonly string[], hook?: SiteIdentityHook): string | undefined {
  const host = normaliseSite(input, hook);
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
export function atlassianTokenSites(token: string): { cloudIds: string[]; orgId?: string; accountId?: string } | undefined {
  const claims = jwtClaims(token);
  if (!claims || claims['iss'] !== ATLASSIAN_ISSUER) return undefined;
  const aud = Array.isArray(claims['aud']) ? claims['aud'] : [claims['aud']];
  const cloudIds = [...new Set(aud.flatMap((a) => (typeof a === 'string' ? (SITE_ARI.exec(a)?.[1] ?? []) : [])))];
  const orgId = claims['https://atlassian.com/orgId'];
  const sub = claims['sub'];
  return {
    cloudIds,
    ...(typeof orgId === 'string' && orgId ? { orgId } : {}),
    ...(typeof sub === 'string' && sub ? { accountId: sub } : {}),
  };
}

/** The display name of the account an Atlassian token belongs to, from `/me`. */
export async function fetchAtlassianName(token: string, accountId: string, fetchFn: FetchFn = fetch): Promise<string | undefined> {
  const res = await fetchFn(ATLASSIAN_ME, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    // The token must never follow a redirect to another host.
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  const text = await readTextLimited(res, 256 * 1024);
  if (!res.ok) throw new HttpError(ATLASSIAN_ME, res.status, text);
  const me = parseJson<{ account_id?: unknown; name?: unknown }>(text, ATLASSIAN_ME);
  // Only trust a profile for the same account as the token.
  if (me.account_id !== accountId || typeof me.name !== 'string' || !me.name.trim()) return undefined;
  return me.name.trim().slice(0, 200);
}

/**
 * The cloud id of an Atlassian site, from its public tenant_info. No
 * redirects, and errors never quote the response: the host can come from a
 * tool argument, so this must not become a way to read other servers.
 */
export async function lookupCloudId(host: string, fetchFn: FetchFn = fetch): Promise<string> {
  if (normaliseSite(host) !== host) throw new Error(`${host} is not a site hostname`);
  let info: { cloudId?: unknown };
  try {
    info = await getJson<{ cloudId?: unknown }>(`https://${host}/_edge/tenant_info`, fetchFn, { redirect: 'error' });
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) throw new Error(`${host} is not an Atlassian Cloud site`);
    throw new Error(`Could not look up the Atlassian site ${host}${err instanceof HttpError ? ` (HTTP ${err.status})` : ''}`);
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

/** Placeholders an endpoint URL may contain, filled per site. `{cloudId}` needs the Atlassian hook. */
const ENDPOINT_PLACEHOLDER = /\{(site|cloudId)\}/g;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const isEndpointTemplate = (url: string): boolean => /\{(site|cloudId)\}/.test(url);

/**
 * Fills `{site}` (the hostname) and, with the Atlassian hook, `{cloudId}` (from
 * the site's public tenant_info) into an endpoint URL, for example a Forge app
 * REST API: `https://api.atlassian.com/svc/jira/{cloudId}/apps/<app-id>_<env-id>/a2a`
 * or `https://{site}/gateway/api/svc/jira/apps/<app-id>_<env-id>/a2a`.
 * Both values are validated, so they cannot change the URL's structure.
 */
export async function fillEndpoint(template: string, host: string | undefined, fetchFn: FetchFn = fetch, hook?: SiteIdentityHook): Promise<string> {
  if (!isEndpointTemplate(template)) return template;
  if (template.includes('{cloudId}') && !hook) throw new Error('{cloudId} needs "siteIdentity": "atlassian" in the profile');
  if (!host) throw new Error('This endpoint is per site ({site} or {cloudId}); choose a site');
  if (normaliseSite(host) !== host) throw new Error(`${host} is not a site hostname`);
  const cloudId = template.includes('{cloudId}') ? await hook!.lookup(host, fetchFn) : undefined;
  if (cloudId !== undefined && !UUID.test(cloudId)) throw new Error(`${host} reported an unexpected cloud id`);
  return template.replace(ENDPOINT_PLACEHOLDER, (_, key: string) => (key === 'site' ? host : cloudId!));
}

/** A template filled with sample values, to validate its shape when the profile is loaded. */
export const sampleEndpoint = (template: string): string =>
  template.replace(ENDPOINT_PLACEHOLDER, (_, key: string) => (key === 'site' ? 'example.atlassian.net' : '00000000-0000-4000-8000-000000000000'));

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

/** Sites already reported as unchecked, so each is logged once. */
const unchecked = new Set<string>();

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
  if (!claims || !claims.cloudIds.length) {
    // Nothing to check the site against: keep it as a label, never as a confirmed site.
    if (host && !unchecked.has(host)) {
      unchecked.add(host);
      log(`Could not read the Atlassian site from this sign-in's token, so ${host} is not checked; it is a label only.`);
    }
    return host ? { host } : undefined;
  }

  const stored = await sign.storedSite();
  const storedValid = stored?.cloudId !== undefined && claims.cloudIds.includes(stored.cloudId);
  let site: SiteIdentity;
  let changed = false;
  if (storedValid && (!host || stored.host === host)) {
    site = stored;
  } else if (host) {
    const cloudId = await lookupCloudId(host, fetchFn);
    if (!claims.cloudIds.includes(cloudId)) {
      throw new SiteMismatchError(host, { cloudId: claims.cloudIds[0]!, ...(claims.orgId ? { orgId: claims.orgId } : {}) });
    }
    site = { host, cloudId, ...(claims.orgId ? { orgId: claims.orgId } : {}) };
    changed = true;
  } else {
    site = { cloudId: claims.cloudIds[0]!, ...(claims.orgId ? { orgId: claims.orgId } : {}) };
    changed = true;
  }
  const withAccount = await addAccount(site, token, claims.accountId, fetchFn);
  if (changed || withAccount !== site) await sign.saveSite(withAccount);
  return withAccount;
}

/** Records the account once per sign-in: its id from the token, its name from `/me` (best effort). */
async function addAccount(site: SiteIdentity, token: string, accountId: string | undefined, fetchFn: FetchFn): Promise<SiteIdentity> {
  if (!accountId || site.accountId === accountId) return site;
  const { accountName: _old, ...rest } = site;
  const name = await fetchAtlassianName(token, accountId, fetchFn).catch(() => undefined);
  return { ...rest, accountId, ...(name ? { accountName: name } : {}) };
}

/** Records a site named at login (no configured site) after checking it against the token. */
export async function confirmSite(sign: SiteStore, host: string, fetchFn: FetchFn = fetch): Promise<SiteIdentity> {
  const token = await sign.accessToken();
  const claims = atlassianTokenSites(token);
  if (!claims?.cloudIds.length) throw new Error('This sign-in does not name an Atlassian site');
  const cloudId = await lookupCloudId(host, fetchFn);
  if (!claims.cloudIds.includes(cloudId)) throw new SiteMismatchError(host, { cloudId: claims.cloudIds[0]! });
  const stored = await sign.storedSite();
  // Keep an account already recorded for this token; addAccount fills it in otherwise.
  const known =
    stored?.accountId && stored.accountId === claims.accountId
      ? { accountId: stored.accountId, ...(stored.accountName ? { accountName: stored.accountName } : {}) }
      : {};
  const site = await addAccount({ host, cloudId, ...(claims.orgId ? { orgId: claims.orgId } : {}), ...known }, token, claims.accountId, fetchFn);
  await sign.saveSite(site);
  return site;
}

/** "Name (account id)" or the id alone. */
export function describeAccount(site: SiteIdentity | undefined): string | undefined {
  if (!site?.accountId) return undefined;
  return site.accountName ? `${site.accountName} (${site.accountId})` : site.accountId;
}

/**
 * A site identity hook: what the bridge knows about sign-ins that are bound to
 * one site of a provider. A profile names one with `siteIdentity`.
 */
export interface SiteIdentityHook {
  /** As in "Which Atlassian site did you choose?". */
  readonly label: string;
  /** A bare site name, e.g. `abc` -> `abc.atlassian.net`. */
  expand(bare: string): string;
  /** Whether a host is on the provider's own domain, whose sites can be looked up from a tool argument. */
  ownsHost(host: string): boolean;
  /** Only sign-ins from this authorization server are read: the hook calls the provider with their tokens. */
  acceptsIssuer(issuer: string): boolean;
  /** The sites and account a token names, read locally; undefined for other tokens. */
  tokenSites(token: string): { cloudIds: string[]; orgId?: string; accountId?: string } | undefined;
  /** A site's id from public data (no credentials). */
  lookup(host: string, fetchFn?: FetchFn): Promise<string>;
  /** Works out (and stores) the site a sign-in belongs to; see identifySite. */
  identify(sign: SiteStore, opts: { host?: string; fetchFn?: FetchFn }): Promise<SiteIdentity | undefined>;
  /** Records a site named at login after checking it against the token; see confirmSite. */
  confirm(sign: SiteStore, host: string, fetchFn?: FetchFn): Promise<SiteIdentity>;
}

export const SITE_IDENTITY_KINDS = ['atlassian'] as const;
export type SiteIdentityKind = (typeof SITE_IDENTITY_KINDS)[number];

export const ATLASSIAN_SITES: SiteIdentityHook = {
  label: 'Atlassian site',
  expand: (bare) => `${bare}${ATLASSIAN_SUFFIX}`,
  ownsHost: isAtlassianNetSite,
  acceptsIssuer: isAtlassianIssuer,
  tokenSites: atlassianTokenSites,
  lookup: lookupCloudId,
  identify: identifySite,
  confirm: confirmSite,
};

/** The hook a profile names, if any. */
export const siteIdentityHook = (kind: SiteIdentityKind | undefined): SiteIdentityHook | undefined =>
  kind === 'atlassian' ? ATLASSIAN_SITES : undefined;
