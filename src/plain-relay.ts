/**
 * Plain MCP mode: the sites' resources, resource templates, prompts and completions, forwarded for
 * agents that opt in with `"relay": { "resources": true, "prompts": true }` (step 4 of
 * docs/design/full-mcp-forwarding.md). The bridge routes and labels; payloads pass as they are, except:
 *
 * - resource URIs become `a2a-bridge://<agent>/<site>/<site URI>` (bridged-uri.ts);
 * - prompts are named `<prefix>__<name>`, with a `bridge_site` argument when several sites offer them;
 * - descriptions and names are cleaned and bounded, and resource contents held to the content rules
 *   of tool results (text cleaned and bounded, binary by type and size, never HTML or SVG).
 *
 * Lists never sign in: a site without a usable sign-in is left out until its tools are connected.
 */
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CompleteRequestSchema,
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
  type CompleteResult,
  type Prompt,
  type ReadResourceResult,
  type Resource,
  type ResourceTemplate,
  type ServerCapabilities,
} from '@modelcontextprotocol/sdk/types.js';
import { forwardsApps, parseViewUri } from './apps.ts';
import { bridgedUri, parseBridgedUri } from './bridged-uri.ts';
import { cleanUntrusted, MAX_ANSWER_CHARS, untrustedText } from './format.ts';
import { errorMessage } from './http.ts';
import { log } from './log.ts';
import { SignInRequiredError } from './oauth.ts';
import { exposedName, FAN_OUT_CONCURRENCY, FORWARDED_FILE_TYPES, forwardsType, MAX_DESCRIPTION_CHARS, MAX_ITEM_BYTES, MAX_RESULT_BYTES, NEVER_FORWARDED_TYPES, poolByKey, prefixOf, serverOf, SITE_ARG, takesSite, type ForwardedMcpServer } from './plain.ts';
import type { PlainMcpClient } from './plain-client.ts';
import { findSite, type Integration } from './profiles.ts';
import { oneLine } from './text.ts';
import { DISPLAY_NAME } from './meta.ts';

/** Pages of prompts/list read per site at most. */
const MAX_PROMPT_PAGES = 20;
/** How long one site may take to list its prompts, or to connect for a page of resources, before it is skipped. */
export const SITE_LIST_DEADLINE_MS = 15_000;

/** `work`, or an error once `ms` have passed; the work itself is left to finish or fail on its own. */
async function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} s`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
/** Prompts forwarded per agent at most. */
export const MAX_PLAIN_PROMPTS = 100;
/** Completion values passed on at most (MCP's own limit). */
const MAX_COMPLETIONS = 100;

export const forwardsResources = (profile: Integration): boolean => profile.mcpMode === 'plain' && profile.relay?.resources === true;
export const forwardsPrompts = (profile: Integration): boolean => profile.mcpMode === 'plain' && profile.relay?.prompts === true;

/** What the bridge offers the client for the active agents: nothing unless some agent opts in. */
export function relayCapabilities(profiles: readonly Integration[]): ServerCapabilities {
  const resources = profiles.some(forwardsResources);
  // Views are read as resources, so agents that may forward them need resources/read (and nothing more).
  const views = profiles.some(forwardsApps);
  const prompts = profiles.some(forwardsPrompts);
  return {
    ...(resources ? { resources: { subscribe: true, listChanged: true } } : views ? { resources: {} } : {}),
    ...(prompts ? { prompts: { listChanged: true } } : {}),
    ...(resources || prompts ? { completions: {} } : {}),
  };
}

const clean = (text: string, max: number): string => oneLine(cleanUntrusted(text), max);
const description = (site: string | undefined, text: string | undefined): string | undefined => {
  const body = text ? cleanUntrusted(text).trim().slice(0, MAX_DESCRIPTION_CHARS) : '';
  return site ? `[${site}]${body ? ` ${body}` : ''}` : body || undefined;
};

/** A site's resource as the client sees it: the bridge's URI, cleaned text, no icons or _meta (views are served by readView). */
export function bridgedResource(agent: string, site: string | undefined, r: Resource): Resource {
  const text = description(site, r.description);
  return {
    uri: bridgedUri(agent, site, r.uri),
    name: clean(r.name, 200),
    ...(r.title ? { title: clean(r.title, 200) } : {}),
    ...(text ? { description: text } : {}),
    ...(r.mimeType ? { mimeType: oneLine(r.mimeType, 100) } : {}),
    ...(typeof r.size === 'number' ? { size: r.size } : {}),
    ...(r.annotations ? { annotations: r.annotations } : {}),
  };
}

export function bridgedTemplate(agent: string, site: string | undefined, t: ResourceTemplate): ResourceTemplate {
  const text = description(site, t.description);
  return {
    uriTemplate: bridgedUri(agent, site, t.uriTemplate),
    name: clean(t.name, 200),
    ...(t.title ? { title: clean(t.title, 200) } : {}),
    ...(text ? { description: text } : {}),
    ...(t.mimeType ? { mimeType: oneLine(t.mimeType, 100) } : {}),
    ...(t.annotations ? { annotations: t.annotations } : {}),
  };
}

/**
 * A resource read as the client gets it: URIs rewritten, text cleaned and bounded, binary contents of
 * forwarded types within size. HTML and SVG are never forwarded (they can carry script). If nothing is
 * left, the read fails with what was left out.
 */
export function bridgedContents(agent: string, site: string | undefined, result: ReadResourceResult, mimeTypes: readonly string[]): ReadResourceResult {
  const contents: ReadResourceResult['contents'] = [];
  const leftOut: string[] = [];
  let used = 0;
  let chars = MAX_ANSWER_CHARS;
  for (const item of result.contents) {
    const mime = (item.mimeType ?? '').split(';')[0]!.trim().toLowerCase();
    const uri = bridgedUri(agent, site, item.uri);
    if ('text' in item && typeof item.text === 'string') {
      if (NEVER_FORWARDED_TYPES.includes(mime)) {
        leftOut.push(`${mime} text`);
        continue;
      }
      const text = untrustedText(item.text, Math.max(0, chars));
      chars -= text.length;
      contents.push({ uri, ...(item.mimeType ? { mimeType: item.mimeType } : {}), text });
    } else if ('blob' in item && typeof item.blob === 'string') {
      const bytes = Math.floor((item.blob.length * 3) / 4);
      if (!forwardsType(mime, FORWARDED_FILE_TYPES, mimeTypes)) leftOut.push(`data of type ${oneLine(mime || 'not given', 60)}`);
      else if (bytes > MAX_ITEM_BYTES || used + bytes > MAX_RESULT_BYTES) leftOut.push(`data over the size limit`);
      else {
        used += bytes;
        contents.push({ uri, mimeType: item.mimeType!, blob: item.blob });
      }
    }
  }
  if (!contents.length && leftOut.length) throw new McpError(ErrorCode.InvalidRequest, `Nothing in this resource can be forwarded: ${leftOut.join(', ')}`);
  return { contents };
}

/** One forwarded prompt: the name the client sees, the site's name, and the sites that offer it. */
interface ExposedPrompt {
  agent: ForwardedMcpServer;
  upstream: string;
  sites: (string | undefined)[];
  prompt: Prompt;
}

/** The sites a list goes through, in order: each forwarding agent's sites. */
interface Source {
  agent: ForwardedMcpServer;
  site: string | undefined;
}

interface Cursor {
  /** Index of the source. */
  i: number;
  /** The site's own cursor. */
  c?: string;
}
const encodeCursor = (c: Cursor): string => Buffer.from(JSON.stringify(c)).toString('base64url');
function decodeCursor(raw: string | undefined, sources: number): Cursor {
  if (raw === undefined) return { i: 0 };
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Cursor;
    if (Number.isInteger(c.i) && c.i >= 0 && c.i <= sources && (c.c === undefined || typeof c.c === 'string')) return c;
  } catch {
    // Refused below.
  }
  throw new McpError(ErrorCode.InvalidParams, 'Invalid cursor');
}

export interface RelayRouterDeps {
  servers: ReadonlyMap<string, ForwardedMcpServer>;
  /** Asks the user to pick one of `sites` (throws when that is not possible). */
  askForSite(profile: Integration, sites: string[]): Promise<string>;
  /** How long a site may take to list (default `SITE_LIST_DEADLINE_MS`); for tests. */
  listDeadlineMs?: number;
}

/** Handles resources, prompts and completions for the plain agents that forward them. */
export class RelayRouter {
  readonly #deps: RelayRouterDeps;
  /** Prompts as last listed, by the name the client sees. */
  #prompts = new Map<string, ExposedPrompt>();

  constructor(deps: RelayRouterDeps) {
    this.#deps = deps;
  }

  /** Installs the request handlers on `server` for what `capabilities` (relayCapabilities) offers. */
  register(server: Server, capabilities: ServerCapabilities): void {
    if (capabilities.resources) {
      server.setRequestHandler(ListResourcesRequestSchema, async (req) => {
        const { items, nextCursor } = await this.#page(req.params?.cursor, forwardsResources, async (client, site, agent, cursor) => {
          const list = await client.use((c, t) => c.listResources(cursor ? { cursor } : {}, t));
          // Views (ui://) are left out: they are for the client to render, reached through their tools.
          const resources = list.resources.filter((r) => !r.uri.startsWith('ui://'));
          return { items: resources.map((r) => bridgedResource(agent.profile.name, site, r)), nextCursor: list.nextCursor };
        });
        return { resources: items, ...(nextCursor ? { nextCursor } : {}) };
      });
      server.setRequestHandler(ListResourceTemplatesRequestSchema, async (req) => {
        const { items, nextCursor } = await this.#page(req.params?.cursor, forwardsResources, async (client, site, agent, cursor) => {
          const list = await client.use((c, t) => c.listResourceTemplates(cursor ? { cursor } : {}, t));
          const templates = list.resourceTemplates.filter((t) => !t.uriTemplate.startsWith('ui://'));
          return { items: templates.map((r) => bridgedTemplate(agent.profile.name, site, r)), nextCursor: list.nextCursor };
        });
        return { resourceTemplates: items, ...(nextCursor ? { nextCursor } : {}) };
      });
      server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
        const view = parseViewUri(req.params.uri);
        if (view) {
          const agent = this.#deps.servers.get(view.agent);
          if (!agent) throw new McpError(ErrorCode.InvalidParams, `Unknown resource: ${oneLine(req.params.uri, 300)}`);
          return agent.readView(view.upstream);
        }
        // A view's own files: under the bridge's URI from a multi-site view's script, or under the
        // server's URI from a view served as it is (then only one agent with one site may take it).
        const bridged = parseBridgedUri(req.params.uri);
        if (bridged?.upstream.startsWith('ui://') || req.params.uri.startsWith('ui://')) {
          if (bridged) {
            const agent = this.#deps.servers.get(bridged.agent);
            if (!agent?.appsActive) throw new McpError(ErrorCode.InvalidParams, `Unknown resource: ${oneLine(req.params.uri, 300)}`);
            return agent.readViewFile(bridged.site, bridged.upstream);
          }
          const single = [...this.#deps.servers.values()].filter((a) => a.appsActive && !takesSite(a.profile));
          if (single.length !== 1) {
            throw new McpError(ErrorCode.InvalidParams, `Unknown resource: ${oneLine(req.params.uri, 300)}${single.length ? ': several integrations could serve it' : ''}`);
          }
          return single[0]!.readViewFile(single[0]!.sites[0], req.params.uri);
        }
        const { agent, site, upstream, client } = await this.#resourceSite(req.params.uri);
        const result = await client.use((c, t) => c.readResource({ uri: upstream }, t));
        return bridgedContents(agent.profile.name, site, result, agent.profile.forwardedContent?.mimeTypes ?? []);
      });
      server.setRequestHandler(SubscribeRequestSchema, async (req) => {
        const { upstream, client } = await this.#resourceSite(req.params.uri);
        if (!(await client.serverCapabilities()).resources?.subscribe) throw new McpError(ErrorCode.InvalidRequest, 'This site does not offer resource subscriptions');
        await client.use((c, t) => c.subscribeResource({ uri: upstream }, t));
        return {};
      });
      server.setRequestHandler(UnsubscribeRequestSchema, async (req) => {
        const { upstream, client } = await this.#resourceSite(req.params.uri);
        await client.use((c, t) => c.unsubscribeResource({ uri: upstream }, t));
        return {};
      });
    }
    if (capabilities.prompts) {
      server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [...(await this.#listPrompts()).values()].map((p) => p.prompt) }));
      server.setRequestHandler(GetPromptRequestSchema, async (req) => {
        const exposed = await this.#prompt(req.params.name);
        const { [SITE_ARG]: given, ...args } = req.params.arguments ?? {};
        const site = await this.#promptSite(exposed, given);
        const client = await exposed.agent.siteClient(site, { signIn: true });
        const result = await client.use((c, t) => c.getPrompt({ name: exposed.upstream, arguments: args }, t));
        // The messages enter the conversation as the user's words: the user chose the prompt. Passed as they are.
        return { ...result, ...(result.description ? { description: clean(result.description, MAX_DESCRIPTION_CHARS) } : {}) };
      });
    }
    if (capabilities.completions) {
      server.setRequestHandler(CompleteRequestSchema, async (req): Promise<CompleteResult> => {
        const { ref, argument, context } = req.params;
        const empty: CompleteResult = { completion: { values: [] } };
        let client: PlainMcpClient;
        let upstreamRef: typeof ref;
        const contextArgs = { ...(context?.arguments ?? {}) };
        if (ref.type === 'ref/prompt') {
          const exposed = await this.#prompt(ref.name).catch(() => undefined);
          if (!exposed) return empty;
          const offering = exposed.sites.filter((s): s is string => s !== undefined);
          if (argument.name === SITE_ARG) {
            const values = offering.filter((s) => s.startsWith(argument.value)).slice(0, MAX_COMPLETIONS);
            return { completion: { values, total: values.length, hasMore: false } };
          }
          const given = contextArgs[SITE_ARG];
          delete contextArgs[SITE_ARG];
          const site = this.#knownSite(exposed, given);
          if (site === null) return empty;
          client = await exposed.agent.siteClient(site, { signIn: false }).catch(() => undefined as never);
          if (!client) return empty;
          upstreamRef = { type: 'ref/prompt', name: exposed.upstream };
        } else {
          const found = await this.#resourceSite(ref.uri, false).catch(() => undefined);
          if (!found) return empty;
          client = found.client;
          upstreamRef = { type: 'ref/resource', uri: found.upstream };
        }
        if (!(await client.serverCapabilities()).completions) return empty;
        const result = await client.use((c, t) => c.complete({ ref: upstreamRef, argument, ...(Object.keys(contextArgs).length ? { context: { arguments: contextArgs } } : {}) }, t));
        const values = result.completion.values.slice(0, MAX_COMPLETIONS).map((v) => oneLine(v, 1_000));
        return { completion: { ...result.completion, values } };
      });
    }
  }

  /** The sites of the agents that forward `what`, in order. */
  #sources(forwards: (p: Integration) => boolean): Source[] {
    return [...this.#deps.servers.values()].filter((a) => forwards(a.profile)).flatMap((agent) => agent.sites.map((site) => ({ agent, site })));
  }

  /**
   * One page of a merged list: the next page of one site, going on to the next site when one has no more
   * (or can't be listed without a sign-in). The cursor records the site and its own cursor.
   */
  async #page<T>(
    raw: string | undefined,
    forwards: (p: Integration) => boolean,
    fetch: (client: PlainMcpClient, site: string | undefined, agent: ForwardedMcpServer, cursor: string | undefined) => Promise<{ items: T[]; nextCursor?: string | undefined }>,
  ): Promise<{ items: T[]; nextCursor?: string }> {
    const sources = this.#sources(forwards);
    let { i, c } = decodeCursor(raw, sources.length);
    for (; i < sources.length; i++, c = undefined) {
      const { agent, site } = sources[i]!;
      try {
        const client = await within(
          this.#deps.listDeadlineMs ?? SITE_LIST_DEADLINE_MS,
          'connecting',
          agent.siteClient(site, { signIn: false }).then(async (client) => ((await client.serverCapabilities()).resources ? client : undefined)),
        );
        if (!client) continue;
        const page = await fetch(client, site, agent, c);
        const next = page.nextCursor ? encodeCursor({ i, c: page.nextCursor }) : i + 1 < sources.length ? encodeCursor({ i: i + 1 }) : undefined;
        return { items: page.items, ...(next ? { nextCursor: next } : {}) };
      } catch (err) {
        if (!(err instanceof SignInRequiredError)) log(`${agent.profile.name}${site ? `@${site}` : ''}: could not list its resources: ${oneLine(errorMessage(err), 300)}`);
      }
    }
    return { items: [] };
  }

  /** The agent, site and site URI a bridged resource URI names, and the site's client. */
  async #resourceSite(uri: string, signIn = true): Promise<{ agent: ForwardedMcpServer; site: string | undefined; upstream: string; client: PlainMcpClient }> {
    const parsed = parseBridgedUri(uri);
    const agent = parsed ? this.#deps.servers.get(parsed.agent) : undefined;
    if (!parsed || !agent || !forwardsResources(agent.profile) || !agent.sites.includes(parsed.site)) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown resource: ${oneLine(uri, 300)}`);
    }
    const client = await agent.siteClient(parsed.site, { signIn });
    return { agent, site: parsed.site, upstream: parsed.upstream, client };
  }

  /** Every forwarding agent's prompts, listed from its sites (without signing in) and merged by name. */
  async #listPrompts(): Promise<Map<string, ExposedPrompt>> {
    const prompts = new Map<string, ExposedPrompt>();
    const perAgent = new Map<ForwardedMcpServer, number>();
    // Listed side by side (a few at a time per server), each site within a deadline, then merged in site order.
    const sources = this.#sources(forwardsPrompts);
    const lists = await poolByKey(sources, ({ agent, site }) => `${agent.profile.name}\n${serverOf(agent.profile, site ?? '')}`, FAN_OUT_CONCURRENCY, async ({ agent, site }) => {
      try {
        return await within(this.#deps.listDeadlineMs ?? SITE_LIST_DEADLINE_MS, 'listing', this.#sitePrompts(agent, site));
      } catch (err) {
        if (!(err instanceof SignInRequiredError)) log(`${agent.profile.name}${site ? `@${site}` : ''}: could not list its prompts: ${oneLine(errorMessage(err), 300)}`);
        return [];
      }
    });
    for (const [index, { agent, site }] of sources.entries()) {
      for (const prompt of lists[index]!) {
        const name = exposedName(prefixOf(agent.profile), prompt.name);
        if (!name || prompt.arguments?.some((a) => a.name === SITE_ARG)) continue;
        const known = prompts.get(name);
        if (known) {
          // The first site's definition is used; the others offer the same name.
          if (known.agent === agent) known.sites.push(site);
          continue;
        }
        const count = perAgent.get(agent) ?? 0;
        if (count >= MAX_PLAIN_PROMPTS) continue;
        perAgent.set(agent, count + 1);
        prompts.set(name, { agent, upstream: prompt.name, sites: [site], prompt });
      }
    }
    for (const [name, exposed] of prompts) exposed.prompt = this.#exposedPrompt(name, exposed);
    this.#prompts = prompts;
    return prompts;
  }

  /** One site's prompts, all pages up to the limit, without signing in; none when the server offers none. */
  async #sitePrompts(agent: ForwardedMcpServer, site: string | undefined): Promise<Prompt[]> {
    const client = await agent.siteClient(site, { signIn: false });
    if (!(await client.serverCapabilities()).prompts) return [];
    const listed: Prompt[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PROMPT_PAGES; page++) {
      const list = await client.use((c, t) => c.listPrompts(cursor ? { cursor } : {}, t));
      listed.push(...list.prompts);
      cursor = list.nextCursor;
      if (!cursor) break;
    }
    return listed;
  }

  /** The prompt as the client sees it: its name, cleaned text, and `bridge_site` for an agent with several sites. */
  #exposedPrompt(name: string, { agent, prompt, sites }: ExposedPrompt): Prompt {
    const text = description(undefined, prompt.description);
    const label = `Prompt "${prompt.name}" of ${agent.profile.name}, forwarded by ${DISPLAY_NAME}.`;
    const offering = sites.filter((s): s is string => s !== undefined);
    const args = (prompt.arguments ?? []).map((a) => ({
      name: a.name,
      ...(a.description ? { description: clean(a.description, 500) } : {}),
      ...(a.required !== undefined ? { required: a.required } : {}),
    }));
    if (takesSite(agent.profile)) {
      args.push({ name: SITE_ARG, description: `Site to use: ${offering.join(', ')}. When left out and several sites offer the prompt, the user is asked.`, required: false });
    }
    return {
      name,
      ...(prompt.title ? { title: clean(prompt.title, 200) } : {}),
      description: text ? `${label}\n\n${text}` : label,
      ...(args.length ? { arguments: args } : {}),
    };
  }

  /** A forwarded prompt by the client's name, listing again once if it isn't known yet. */
  async #prompt(name: string): Promise<ExposedPrompt> {
    const exposed = this.#prompts.get(name) ?? (await this.#listPrompts()).get(name);
    if (!exposed) throw new McpError(ErrorCode.InvalidParams, `Unknown prompt: ${oneLine(name, 130)}`);
    return exposed;
  }

  /** The site a prompt runs on without asking: the one given, the default, or the only one; null when that needs the user. */
  #knownSite(exposed: ExposedPrompt, given: unknown): string | undefined | null {
    const { profile } = exposed.agent;
    if (!takesSite(profile)) return exposed.sites[0];
    if (given !== undefined) {
      const found = typeof given === 'string' ? findSite(profile, given) : undefined;
      if (!found || !exposed.sites.includes(found)) {
        throw new McpError(ErrorCode.InvalidParams, `${exposed.upstream} is not offered on ${oneLine(String(given), 100)}. Sites that offer it: ${exposed.sites.join(', ')}.`);
      }
      return found;
    }
    if (profile.defaultSite && exposed.sites.includes(profile.defaultSite)) return profile.defaultSite;
    return exposed.sites.length === 1 ? exposed.sites[0] : null;
  }

  async #promptSite(exposed: ExposedPrompt, given: unknown): Promise<string | undefined> {
    const known = this.#knownSite(exposed, given);
    if (known !== null) return known;
    return this.#deps.askForSite(exposed.agent.profile, exposed.sites.filter((s): s is string => s !== undefined));
  }
}
