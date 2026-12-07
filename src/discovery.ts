/**
 * Finding an agent from one URL (a profile's `url`), along a fallback chain:
 *
 *   1. a static agent card, public, without credentials: the URL itself when it
 *      ends in `.json`, else `<url>/.well-known/agent-card.json`, then
 *      `<url>/.well-known/agent.json` (never the origin's card when the URL has
 *      a path: on a shared host it would describe someone else's agent);
 *   2. otherwise A2A tools over MCP at the URL (with credentials): the one set
 *      of default-stem tools the server offers, and the card from its card
 *      tool (see McpToolsClient);
 *   3. the binding a card names: the MCP tools binding extension
 *      (see the README), else a JSON-RPC interface, with
 *      `{site}` and `{cloudId}` filled in as in a profile's `endpoint`.
 *
 * A card fetched over MCP (step 2) may only confirm the MCP server it came
 * from: its interfaces and any other MCP URL are ignored.
 */
import { z } from 'zod';
import { cardShape, findEndpoint, type AgentCard, type Endpoint } from './card.ts';
import { assertNoDowngrade, assertSecureUrl, errorMessage, readTextLimited, type FetchFn } from './http.ts';
import { A2A_METHODS, TOOL_NAME, type ToolMap } from './mcp-tools.ts';
import { DEFAULT_RETRY, withRetries } from './retry.ts';
import { fillEndpoint, sampleEndpoint, type SiteIdentityHook } from './sites.ts';
import { oneLine } from './text.ts';

/** The URI of the MCP tools binding extension: an RFC 4151 tag, an identifier rather than a link. */
/** Agents declare this URI in their cards, so it keeps the project's old name for good. */
export const MCP_TOOLS_EXTENSION = 'tag:kelemen-marton.github.io,2026:a2a-bridge-for-mcp-clients/mcp-tools-binding/v1';

/** How long one static card probe may take. */
const PROBE_TIMEOUT_MS = 15_000;

const secureTemplate = z
  .string()
  .max(2_000)
  .refine((u) => {
    try {
      assertSecureUrl(sampleEndpoint(u), 'URL');
      return true;
    } catch {
      return false;
    }
  }, 'must be an https URL (http only for loopback hosts); {site} and {cloudId} may be used');

const toolName = z.string().regex(TOOL_NAME, 'must be an MCP tool name');

/** The extension's params. Unknown params are ignored, so later minor additions stay compatible. */
const BindingParams = z.object({
  mcpUrl: secureTemplate,
  version: z.enum(['1.0', '1.1']).optional(),
  tools: z.object(Object.fromEntries(A2A_METHODS.map((m) => [m, toolName])) as Record<(typeof A2A_METHODS)[number], typeof toolName>).optional(),
  resultEnvelope: z.enum(['content-json']).optional(),
});

export type McpToolsBinding = z.infer<typeof BindingParams>;

/**
 * The MCP tools binding a card declares: its params, or why they cannot be
 * used. Undefined when the card does not declare the extension.
 */
export function mcpToolsBinding(card: AgentCard): { params: McpToolsBinding } | { problem: string } | undefined {
  const declared = card.capabilities?.extensions?.find((e) => e?.uri === MCP_TOOLS_EXTENSION);
  if (!declared) return undefined;
  const parsed = BindingParams.safeParse(declared.params ?? {});
  if (parsed.success) return { params: parsed.data };
  return { problem: parsed.error.issues.map((i) => `${i.path.join('.') || 'params'}: ${i.message}`).join('; ') };
}

/** The static card URLs tried for `url`, in order. */
export function staticCardUrls(url: string): string[] {
  const base = new URL(url);
  base.hash = '';
  if (base.pathname.endsWith('.json')) return [base.href];
  base.search = '';
  const path = base.pathname.replace(/\/+$/, '');
  return ['agent-card.json', 'agent.json'].map((file) => {
    const candidate = new URL(base.href);
    candidate.pathname = `${path}/.well-known/${file}`;
    return candidate.href;
  });
}

const looksLikeCard = (raw: unknown): raw is AgentCard =>
  typeof raw === 'object' &&
  raw !== null &&
  !Array.isArray(raw) &&
  (Array.isArray((raw as AgentCard).supportedInterfaces) || typeof (raw as AgentCard).url === 'string' || typeof (raw as AgentCard).name === 'string');

/** A probe that found no card: `absent` when the answer says so, else it may be a passing failure. */
interface NoCard {
  reason: string;
  absent: boolean;
}
/** Statuses that say there is no card here; others (408, 429, 5xx) may pass. */
const definitelyNoCard = (status: number): boolean => status >= 400 && status < 500 && status !== 408 && status !== 429;

/**
 * One public GET for a card, without credentials or redirects. Anything that
 * is not a card comes back as the reason, never as an exception: `absent`
 * for an answer that says so (a 4xx, HTML, an SSE stream, non-JSON, JSON that
 * is not a card), not for one that may pass (a timeout, a network error,
 * 408, 429 or 5xx after retries).
 */
async function probe(url: string, fetchFn: FetchFn, timeoutMs: number): Promise<{ card: AgentCard } | NoCard> {
  const signal = AbortSignal.timeout(timeoutMs);
  let res: Response;
  try {
    res = await withRetries(() => fetchFn(url, { headers: { accept: 'application/json' }, redirect: 'error', signal }), {
      idempotent: true,
      signal,
      label: url,
      policy: DEFAULT_RETRY,
    });
  } catch (err) {
    return { reason: signal.aborted ? 'timed out' : oneLine(errorMessage(err), 200), absent: false };
  }
  const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (!res.ok || type === 'text/event-stream' || type === 'text/html') {
    await res.body?.cancel().catch(() => {});
    if (res.ok) return { reason: `not a card (${oneLine(type, 60)})`, absent: true };
    return { reason: `HTTP ${res.status}`, absent: definitelyNoCard(res.status) };
  }
  try {
    const raw: unknown = JSON.parse(await readTextLimited(res));
    const card = looksLikeCard(raw) ? cardShape(raw) : undefined;
    return card ? { card } : { reason: 'not an agent card', absent: true };
  } catch (err) {
    if (signal.aborted) return { reason: 'timed out', absent: false };
    // Not JSON, or larger than any card: not a card. Other read errors may pass.
    return err instanceof SyntaxError ? { reason: 'not JSON', absent: true } : { reason: oneLine(errorMessage(err), 200), absent: /too large|exceeded/i.test(errorMessage(err)) };
  }
}

export interface StaticCardSearch {
  card?: AgentCard;
  /** Where the card was found. */
  cardUrl?: string;
  /** What was tried and why it was not a card, one entry per URL. */
  tried: string[];
  /** Set when a probe failed in a way that may pass, so the absence of a card is not known. */
  unsure?: boolean;
}

/** Step 1: the first static card found for `url`, publicly. */
export async function findStaticCard(url: string, fetchFn: FetchFn = fetch, timeoutMs = PROBE_TIMEOUT_MS): Promise<StaticCardSearch> {
  const tried: string[] = [];
  for (const candidate of staticCardUrls(url)) {
    const result = await probe(candidate, fetchFn, timeoutMs);
    if ('card' in result) return { card: result.card, cardUrl: candidate, tried };
    tried.push(`${candidate} (${result.reason})`);
    // A failure that may pass leaves open whether there is a card: stop rather than guess.
    if (!result.absent) return { tried, unsure: true };
  }
  return { tried };
}

/** How a card says to reach its agent. */
export interface CardBinding {
  endpoint: Endpoint;
  /** Over MCP tools: the tool names, or undefined to find them at the server. */
  tools?: ToolMap;
}

/**
 * Step 3: the binding a public card names. The MCP tools binding extension
 * wins; else the card's JSON-RPC interface. URLs may use `{site}`, and
 * `{cloudId}` with the profile's site identity hook, and may not downgrade from an https card to cleartext.
 * Undefined when the card names neither; `log` hears about an unusable extension.
 */
export async function bindingFromCard(
  card: AgentCard,
  cardUrl: string,
  {
    site,
    fetchFn = fetch,
    log,
    hook,
  }: { site?: string; fetchFn?: FetchFn; log?: (message: string) => void; hook?: SiteIdentityHook | undefined } = {},
): Promise<CardBinding | undefined> {
  const settle = async (template: string, what: string): Promise<string> => {
    const url = await fillEndpoint(template, site, fetchFn, hook);
    assertSecureUrl(url, what);
    assertNoDowngrade(url, cardUrl, what);
    return url;
  };
  const extension = mcpToolsBinding(card);
  if (extension && 'params' in extension) {
    const { mcpUrl, version, tools } = extension.params;
    return {
      endpoint: { url: await settle(mcpUrl, `MCP server named by ${cardUrl}`), version: version ?? '1.0', transport: 'mcp-tools' },
      ...(tools ? { tools } : {}),
    };
  }
  if (extension) log?.(`The agent card at ${cardUrl} declares the MCP tools binding, but it cannot be used: ${oneLine(extension.problem, 300)}`);
  const endpoint = findEndpoint(card);
  if (!endpoint) return undefined;
  return { endpoint: { ...endpoint, url: await settle(endpoint.url, `A2A endpoint named by ${cardUrl}`) } };
}

/**
 * Step 2's card, fetched over MCP from `mcpUrl`: it may only confirm that
 * server. Returns the A2A version its binding extension states for that same
 * server, and notes on what was ignored.
 */
export async function confirmMcpCard(
  card: AgentCard,
  mcpUrl: string,
  { site, fetchFn = fetch, hook }: { site?: string; fetchFn?: FetchFn; hook?: SiteIdentityHook | undefined } = {},
): Promise<{ version?: '1.0' | '1.1'; ignored: string[] }> {
  const ignored: string[] = [];
  if (card.supportedInterfaces?.length || card.url || card.additionalInterfaces?.length) {
    ignored.push('the interfaces it lists (a card fetched over MCP cannot move the agent)');
  }
  const extension = mcpToolsBinding(card);
  if (!extension) return { ignored };
  if ('problem' in extension) return { ignored: [...ignored, `its MCP tools binding (${oneLine(extension.problem, 200)})`] };
  const named = await fillEndpoint(extension.params.mcpUrl, site, fetchFn, hook).catch(() => extension.params.mcpUrl);
  if (named !== mcpUrl) return { ignored: [...ignored, `its MCP tools binding for ${oneLine(named, 200)}, another server`] };
  return { ...(extension.params.version ? { version: extension.params.version } : {}), ignored };
}
