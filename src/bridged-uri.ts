/**
 * Resource URIs as the MCP client sees them in plain mode: `a2a-bridge://<agent>/<site>/<upstream URI>`,
 * with the site's own URI appended as it is (so templates keep their `{variables}`). The bridge finds the
 * site from the first two segments and passes the rest to that site unchanged.
 *
 * Agent names and site labels or hostnames contain no `/`, and `_` (the agent without sites) is neither.
 */
/** Kept from before the rename (`a2a-bridge`), so resource URIs clients saved keep working. */
export const BRIDGE_SCHEME = 'a2a-bridge://';
const NO_SITE = '_';

export function bridgedUri(agent: string, site: string | undefined, uri: string): string {
  return `${BRIDGE_SCHEME}${agent}/${site ?? NO_SITE}/${uri}`;
}

/** The agent, site and site URI a bridged URI names, or undefined when it is not one. */
export function parseBridgedUri(uri: string): { agent: string; site: string | undefined; upstream: string } | undefined {
  if (!uri.startsWith(BRIDGE_SCHEME)) return undefined;
  const rest = uri.slice(BRIDGE_SCHEME.length);
  const first = rest.indexOf('/');
  const second = first < 0 ? -1 : rest.indexOf('/', first + 1);
  if (first <= 0 || second <= first + 1) return undefined;
  const agent = rest.slice(0, first);
  const site = rest.slice(first + 1, second);
  const upstream = rest.slice(second + 1);
  if (!upstream) return undefined;
  return { agent, site: site === NO_SITE ? undefined : site, upstream };
}
