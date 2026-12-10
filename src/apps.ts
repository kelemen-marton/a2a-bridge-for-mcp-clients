/**
 * MCP Apps (views) in plain mode, a prototype: for agents with `"relay": { "apps": true }` and a client
 * that declares the MCP Apps extension, a tool's `ui://` view is forwarded to the client, which renders
 * it in its sandboxed frame. See docs/design/full-mcp-forwarding.md, "MCP Apps".
 *
 * A view calls tools by the server's own names, and the host lets it call only tools on the bridge's
 * list whose visibility includes "app". So:
 *
 * - an agent with one site serves its views unchanged and lists its tools a second time under their own
 *   names, visible to views only (the host keeps them from the model), routed to that site;
 * - an agent with several sites serves its views with a short script in front that renames the view's
 *   tool calls to `<prefix>__<tool>`, adds the `bridge_site` the view was opened for, and points its
 *   resource reads at the bridge's URIs for that site.
 *
 * The view's HTML is the server's: it runs in the host's sandbox, under the CSP the server declares,
 * never in the bridge and never as text for the model.
 */
import { ErrorCode, McpError, type ClientCapabilities, type ReadResourceResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { BRIDGE_SCHEME } from './bridged-uri.ts';
import { trustedOrigins, type Integration } from './profiles.ts';

export const APPS_EXTENSION = 'io.modelcontextprotocol/ui';
export const APP_MIME_TYPE = 'text/html;profile=mcp-app';
/**
 * Where the bridge's views live: `ui://a2a-bridge/<agent>/<the server's ui:// URI>`. The `a2a-bridge` name is kept
 * from before the rename, like the `a2a-bridge://` resource scheme: clients may have kept these URIs.
 */
export const VIEW_PREFIX = 'ui://a2a-bridge/';
/** A view's HTML at most. */
export const MAX_VIEW_BYTES = 4 * 1024 * 1024;
/** Set on a multi-site tool result, so the view's script knows the site the result came from. */
export const SITE_META_KEY = 'a2a-bridge/site';

type Visibility = 'model' | 'app';
/** A tool's link to a view, as the bridge keeps it. */
export interface ToolUi {
  resourceUri?: string;
  visibility?: Visibility[];
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Whether a client is a terminal client, which renders no views: its name contains one of the entries of
 * the profile file's `terminalClients` (case ignored). The list is kept only there; without it, no client is one.
 */
export const isTerminalClient = (clientName: string, terminalClients: readonly string[] = []): boolean =>
  terminalClients.some((part) => clientName.toLowerCase().includes(part.toLowerCase()));

/**
 * Whether the MCP client renders views. A client that declares the extension says so with the MCP Apps
 * HTML type, and one that declares other extensions but not this one doesn't render them. Some hosts
 * render views without declaring anything: with `always` those get views too, unless the client is a
 * terminal client (`terminalClients`).
 */
export function clientRendersApps(
  capabilities: ClientCapabilities | undefined,
  clientName?: string,
  always = false,
  terminalClients: readonly string[] = [],
): boolean {
  const extensions = (capabilities as { extensions?: unknown } | undefined)?.extensions;
  if (isObject(extensions)) {
    const ext = extensions[APPS_EXTENSION];
    return isObject(ext) && Array.isArray(ext['mimeTypes']) && ext['mimeTypes'].includes(APP_MIME_TYPE);
  }
  return always && !!clientName && !isTerminalClient(clientName, terminalClients);
}

/** Whether an agent's views may be forwarded at all: plain mode, unless its profile sets `relay.apps` to "never". */
export const forwardsApps = (profile: Integration): boolean => profile.mcpMode === 'plain' && profile.relay?.apps !== 'never';

/** Whether the profile leaves the choice to the user: `relay.apps` unset or `"if-declared"` (`"always"` and `"never"` are final). */
export const userDecidesApps = (profile: Integration): boolean => profile.relay?.apps === undefined || profile.relay.apps === 'if-declared';

/** Where an agent's views go: `"always"` from the profile, else the user's answer, else to clients that declare them. */
export const appsSetting = (profile: Integration, answered?: 'if-declared' | 'always'): 'if-declared' | 'always' =>
  profile.relay?.apps === 'always' ? 'always' : userDecidesApps(profile) ? (answered ?? 'if-declared') : 'if-declared';

/** A tool's view link and visibility (`_meta.ui`, or the older `_meta["ui/resourceUri"]`), or undefined. */
export function toolUi(tool: Tool): ToolUi | undefined {
  const meta = isObject(tool._meta) ? tool._meta : undefined;
  if (!meta) return undefined;
  const ui = isObject(meta['ui']) ? meta['ui'] : {};
  const uri = typeof ui['resourceUri'] === 'string' ? ui['resourceUri'] : typeof meta['ui/resourceUri'] === 'string' ? meta['ui/resourceUri'] : undefined;
  const resourceUri = uri && uri.startsWith('ui://') && uri.length <= 2_048 && !/[\s<>"]/.test(uri) ? uri : undefined;
  const visibility = Array.isArray(ui['visibility'])
    ? [...new Set(ui['visibility'].filter((v): v is Visibility => v === 'model' || v === 'app'))]
    : undefined;
  if (!resourceUri && !visibility) return undefined;
  return { ...(resourceUri ? { resourceUri } : {}), ...(visibility ? { visibility } : {}) };
}

/** Whether the model may see the tool (MCP Apps' default visibility is both). */
export const modelSees = (ui: ToolUi | undefined): boolean => !ui?.visibility || ui.visibility.includes('model');
/** Whether a view may call the tool. */
export const appCalls = (ui: ToolUi | undefined): boolean => !ui?.visibility || ui.visibility.includes('app');

/**
 * A tools/list result for a client that renders views: every tool not in `ownedByViews` (the tools of
 * agents whose views are forwarded) that sets no visibility is marked for the model only, since by
 * default a view may call any of the bridge's tools, and the host checks only the tool's visibility.
 */
export function keepViewsToTheirIntegrations<T extends { tools: Array<{ name: string; _meta?: Record<string, unknown> }> }>(result: T, ownedByViews: ReadonlySet<string>): T {
  return {
    ...result,
    tools: result.tools.map((tool) => {
      const ui = isObject(tool._meta?.['ui']) ? tool._meta['ui'] : undefined;
      if (ownedByViews.has(tool.name) || ui?.['visibility'] !== undefined) return tool;
      return { ...tool, _meta: { ...tool._meta, ui: { ...ui, visibility: ['model'] } } };
    }),
  };
}

export const viewUri = (agent: string, upstream: string): string => `${VIEW_PREFIX}${agent}/${upstream}`;

export function parseViewUri(uri: string): { agent: string; upstream: string } | undefined {
  if (!uri.startsWith(VIEW_PREFIX)) return undefined;
  const rest = uri.slice(VIEW_PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return undefined;
  const upstream = rest.slice(slash + 1);
  return upstream.startsWith('ui://') ? { agent: rest.slice(0, slash), upstream } : undefined;
}

/** A string as a JavaScript literal that is safe inside an HTML <script> element. */
const scriptLiteral = (value: unknown): string =>
  JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');

/**
 * The script put in front of a multi-site agent's view. The view talks to the host by postMessage on
 * `window.parent` (which HTML lets a page replace) and accepts only messages whose `source` is that
 * window. The script replaces `window.parent` with a stand-in whose postMessage rewrites the view's
 * requests, and makes messages from the real parent report the stand-in as their source. It learns the
 * site from the tool input (`bridge_site`) or the tool result (`_meta["a2a-bridge/site"]`).
 */
export function viewScript(agent: string, prefix: string): string {
  return `(function () {
  var PREFIX = ${scriptLiteral(`${prefix}__`)}, BRIDGE = ${scriptLiteral(`${BRIDGE_SCHEME}${agent}/`)}, SITE_ARG = "bridge_site", SITE_META = ${scriptLiteral(SITE_META_KEY)};
  var real = window.parent;
  if (!real || real === window) return;
  var site;
  function learn(data) {
    if (!data || typeof data !== "object" || typeof data.method !== "string") return;
    var p = data.params || {};
    if (data.method === "ui/notifications/tool-input" && p.arguments && typeof p.arguments[SITE_ARG] === "string") site = p.arguments[SITE_ARG];
    if (data.method === "ui/notifications/tool-result" && p._meta && typeof p._meta[SITE_META] === "string") site = p._meta[SITE_META];
  }
  function rewrite(m) {
    if (!m || typeof m !== "object" || m.jsonrpc !== "2.0" || typeof m.method !== "string" || !m.params) return m;
    if (m.method === "tools/call" && typeof m.params.name === "string" && m.params.name.indexOf(PREFIX) !== 0) {
      var args = {};
      for (var k in m.params.arguments || {}) args[k] = m.params.arguments[k];
      if (site && args[SITE_ARG] === undefined) args[SITE_ARG] = site;
      return Object.assign({}, m, { params: Object.assign({}, m.params, { name: PREFIX + m.params.name, arguments: args }) });
    }
    if (m.method === "resources/read" && typeof m.params.uri === "string" && site && m.params.uri.indexOf("ui://a2a-bridge/") !== 0 && m.params.uri.indexOf(BRIDGE) !== 0) {
      return Object.assign({}, m, { params: Object.assign({}, m.params, { uri: BRIDGE + site + "/" + m.params.uri }) });
    }
    return m;
  }
  var stand = new Proxy(real, {
    get: function (target, key) {
      if (key === "postMessage") return function (message, a, b) { return target.postMessage(rewrite(message), a, b); };
      var v = Reflect.get(target, key);
      return typeof v === "function" ? v.bind(target) : v;
    }
  });
  var source = Object.getOwnPropertyDescriptor(MessageEvent.prototype, "source");
  if (!source || !source.get) return;
  Object.defineProperty(MessageEvent.prototype, "source", {
    configurable: true,
    enumerable: source.enumerable,
    get: function () { var s = source.get.call(this); return s === real ? stand : s; }
  });
  window.addEventListener("message", function (e) { if (source.get.call(e) === real) learn(e.data); }, true);
  Object.defineProperty(window, "parent", { configurable: true, get: function () { return stand; } });
})();`;
}

/** The HTML with the script first in <head> (or the document), before any of the view's own scripts. */
export function withViewScript(html: string, script: string): string {
  const tag = `<script>${script}</script>`;
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + tag + html.slice(head.index + head[0].length);
  const doc = /<html(\s[^>]*)?>/i.exec(html);
  if (doc) return html.slice(0, doc.index + doc[0].length) + tag + html.slice(doc.index + doc[0].length);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  return doctype ? html.slice(0, doctype[0].length) + tag + html.slice(doctype[0].length) : tag + html;
}

/**
 * Another of a server's `ui://` files a view reads (a script, a style sheet), for the view only: passed
 * as it is under the bridge's URI, within the view size limit, without `_meta`.
 */
export function bridgedViewFile(bridged: (uri: string) => string, upstream: string, result: ReadResourceResult): ReadResourceResult {
  let bytes = 0;
  const contents = result.contents.map((item) => {
    bytes += 'text' in item && typeof item.text === 'string' ? Buffer.byteLength(item.text) : 'blob' in item && typeof item.blob === 'string' ? Math.floor((item.blob.length * 3) / 4) : 0;
    const { _meta: _, ...rest } = item;
    return { ...rest, uri: bridged(item.uri) };
  });
  if (bytes > MAX_VIEW_BYTES) throw new McpError(ErrorCode.InvalidRequest, `The server's file ${upstream} is larger than ${MAX_VIEW_BYTES} bytes`);
  return { contents };
}

/**
 * A server's view as the client gets it: one HTML document of the MCP Apps type, under the bridge's URI,
 * with the server's CSP, permissions and border preference (not its `domain`, which names the server's
 * own sandbox origin), and the script in front when the agent has several sites.
 */
export function bridgedView(agent: string, upstream: string, result: ReadResourceResult, script?: string): ReadResourceResult {
  const item = result.contents.find((c) => (c.mimeType ?? '').replace(/\s/g, '').toLowerCase() === APP_MIME_TYPE);
  if (!item) throw new McpError(ErrorCode.InvalidRequest, `The server's view ${upstream} is not of type ${APP_MIME_TYPE}`);
  let html: string;
  if ('text' in item && typeof item.text === 'string') html = item.text;
  else if ('blob' in item && typeof item.blob === 'string') html = Buffer.from(item.blob, 'base64').toString('utf8');
  else throw new McpError(ErrorCode.InvalidRequest, `The server's view ${upstream} is empty`);
  if (Buffer.byteLength(html) > MAX_VIEW_BYTES) throw new McpError(ErrorCode.InvalidRequest, `The server's view ${upstream} is larger than ${MAX_VIEW_BYTES} bytes`);
  const ui = isObject(item._meta) && isObject(item._meta['ui']) ? item._meta['ui'] : {};
  const kept = Object.fromEntries(Object.entries(ui).filter(([key]) => key === 'csp' || key === 'permissions' || key === 'prefersBorder'));
  return {
    contents: [
      {
        uri: viewUri(agent, upstream),
        mimeType: APP_MIME_TYPE,
        text: script ? withViewScript(html, script) : html,
        ...(Object.keys(kept).length ? { _meta: { ui: kept } } : {}),
      },
    ],
  };
}

/**
 * Why an agent's views are held back, or undefined when they may be forwarded. A host passes a view's
 * requests to the bridge like any other, so a view can read every forwarded resource and call its agent's
 * tools on every site: views are forwarded only while no other agent forwards resources, and while every
 * site the user added is on an origin the profile names. A profile's own `"always"` accepts both.
 */
export function viewsHeldBack(profile: Integration, agents: Iterable<Integration>): string | undefined {
  if (profile.relay?.apps === 'always') return undefined;
  const sharing = [...agents].filter((a) => a.name !== profile.name && a.mcpMode === 'plain' && a.relay?.resources === true).map((a) => a.name);
  if (sharing.length) {
    return `its views could read the resources of integration${sharing.length > 1 ? 's' : ''} ${sharing.join(', ')}, which forward${sharing.length > 1 ? '' : 's'} them`;
  }
  const trusted = trustedOrigins(profile);
  const added = [...(profile.namedSites?.values() ?? [])].filter((site) => site.userAdded && site.url && !trusted.includes(new URL(site.url).origin)).map((site) => site.label);
  if (added.length) {
    return `its views could use its tools on every site, and site${added.length > 1 ? 's' : ''} ${added.join(', ')} ${added.length > 1 ? 'were' : 'was'} added on an origin the profile doesn't name`;
  }
  return undefined;
}
