# Design note: forwarding all of MCP in plain mode

Status: steps 1 (content in results), 2 (the SDK client; progress, cancellation, logs and list changes), 3 (elicitation and sampling) and 4 (resources, prompts and completions) are implemented. MCP Apps are a prototype, on by default for clients that declare them (`relay.apps`); see the answer to the open question below and the README. It builds on [plain MCP mode](plain-mcp-mode.md) and the [site-aware MCP router](multi-site-mcp-router.md).

## Problem

Plain mode forwards one part of MCP: tool calls, with text results. Everything else is dropped:

- images, audio, embedded resources and resource links in results are left out with a note;
- `structuredContent` is shown as JSON text only when there is no text;
- progress, log messages and a server's `tools/list_changed` are ignored;
- cancelling a call aborts the HTTP request, but the server is not told;
- a server can't ask the user a question (elicitation) or ask the client's model (sampling) during a call;
- resources, prompts and completions are not forwarded at all.

That was right for an experimental bridge to Rovo agents. As a general router it means some connectors only half work through the bridge. A monitoring server's panel images and rendered views, for example, are lost.

## Goals and non-goals

- **Goal:** a connector used through the bridge behaves as it does when connected directly, for everything a local stdio MCP server can pass on to its client, with the router's site selection and fan-out on top.
- **Goal:** the bridge stays a relay. It routes and labels messages; it doesn't interpret their content.
- **Not a goal:** changing the A2A modes. Native A2A and A2A over MCP keep their text and data results.
- **Not a goal, for now:** MCP tasks (long-running requests, still experimental). The bridge doesn't declare the capability, so servers run those calls as ordinary calls.

## A relay with routing rules

Messages can't be passed through byte for byte. The bridge sits between separate sessions: one with the client over stdio, and one per site over HTTP, with the bridge's own sign-in. Payloads pass through unchanged. For everything else, the bridge does the same few things for every kind of message:

| Rule | What it does |
| --- | --- |
| Map identifiers | Request IDs, progress tokens, and the request named in a cancellation are numbered per session. The bridge maps them in both directions; neither side sees the other's numbers. |
| Route by name | Tool and prompt names carry `<prefix>__`; resource URIs carry the agent and site (below). The bridge reads the site from them, strips them on the way in and adds them on the way out. |
| Mirror capabilities | A site is told the bridge supports elicitation, sampling or logging only if the client does. The bridge offers the client resources or prompts only if an active agent forwards them. |
| Label and bound | Everything from a site says which agent and site it came from, and has a size limit. Text stays delimited as untrusted. |
| Fan out | One request goes to several sites, what comes back is labelled per site, and the results are combined. |

A message the bridge has no rule for can't be forwarded: the bridge wouldn't know which site it is for. Such requests get `-32601` (method not found). Each new MCP method gets a routing rule, not an implementation.

## The MCP client to each site

Today plain mode uses the bridge's own small MCP client (`src/mcp-tools.ts`). It sends a request, reads the matching response, and ignores everything else on the stream. Relaying needs much more: answering a server's requests during a call, a standing stream for notifications between calls, cancellation, resuming a dropped stream, and protocol version negotiation.

**Decision: plain mode moves to the SDK's `Client` with its Streamable HTTP transport.** The SDK already does the ID mapping, progress callbacks, cancellation, request handlers and the standing stream, and it is tested against the specification. Extending our own client would mean writing that again, which is exactly what this note is meant to avoid. No new dependency: the SDK is already one.

The bridge keeps its guarantees by giving the transport its own `fetch`:

- **HTTPS only:** the site URL is checked with `assertSecureUrl` before a client is created, as today.
- **Sign-in:** the bridge's `fetch` adds the bearer token. On 401 it renews the token and retries once, as today. The SDK's own OAuth provider is not used, so tokens stay bound to issuer, token endpoint and site as they are now.
- **No redirects:** every request is sent with `redirect: 'error'`, whatever the transport asks for. A test checks that a redirect from a site fails the request.
- **Retries:** only for requests that are safe to repeat. The `fetch` reads the JSON-RPC method from the body: `tools/call` and `sampling` answers are never retried, and lists and reads are.
- **Size bounds:** a JSON response body is read up to `MAX_RESPONSE_BYTES`. An event stream is wrapped in a counting stream that fails it when one event goes over `MAX_RESPONSE_BYTES`, and a call's stream when it goes over twice that. The standing stream lasts for the session, so it has no total; it is held by the per-event bound and the rate limits below.
- **Tracing:** the `traceparent` header is added, as today.
- **Expired sessions:** when a site answers 404 to a session, the bridge starts a new client once and repeats the request if it is safe to repeat, as today.

A2A over MCP keeps today's client: it needs only tool calls, and it works. The two can be merged later once the SDK path has proved itself.

## 1. Every kind of content in results

| Content | Forwarded as |
| --- | --- |
| `text` | Text, inside the `<agent-answer>` delimiters, as today. |
| `image`, `audio` | As they are, if the MIME type is on the allowlist (below) and within size. Otherwise left out with a note, as today. |
| `resource` (embedded), text | As a resource item, with its text cleaned and its closing tags neutralised like answer text. URI rewritten (step 4). |
| `resource` (embedded), binary | As a resource item, within size and on the allowlist. URI rewritten. |
| `resource_link` | As a link with its URI rewritten, so the client can read it through the bridge (step 4). Until step 4, as a line of text in the answer: name, URI and MIME type. |
| `structuredContent` | As it is, within size. In a fan-out, as `{ "<site>": <structured content>, … }`. |
| `annotations`, `_meta` on items | As they are, except `_meta` keys the bridge rewrites (UI resource URIs, step 4). |

**Delimiting with several items.** The note and `<agent-answer>` open the result as the first text item, and `</agent-answer>` closes it as the last. Non-text items sit between them, in the server's order. Text inside can't close the block early, as today. The bridge's metadata block follows the closing tag.

**`outputSchema`** is forwarded only for tools that can't fan out (an agent with one site, or a tool in `fanOut.exclude`). A fan-out result can't match a single site's schema, and the client must be able to rely on it. For other tools, `structuredContent` is still forwarded, but without a schema.

**Allowlist.** `image/png`, `image/jpeg`, `image/gif`, `image/webp`; `audio/wav`, `audio/mpeg`, `audio/ogg`, `audio/webm`; for embedded binary resources also `application/pdf`. Others are left out with a note naming the type. An agent can widen it with `forwardedContent.mimeTypes`, never to `image/svg+xml` or `text/html` outside step 4's UI resources: both can carry script.

**Sizes.** An item at most 4 MiB decoded, a result at most 8 MiB, `structuredContent` at most 1 MiB. In a fan-out the result budget is shared equally between the sites, as the router does for text.

**Fan-out.** Each site's items get their own `<agent-answer site="…">` section, in the order of `bridge_sites`.

## 2. Flows during a call

- **Progress.** If the client's request has a progress token, the bridge asks the site for progress and passes it on with the client's token. Single site: values and messages as they are. Fan-out: values from several sites wouldn't keep increasing, so the bridge sends its own: `progress` is the number of finished sites plus the finished fraction of the others where known, `total` is the number of sites, and `message` is the latest site message prefixed with its site. At most 10 progress notifications per second reach the client.
- **Cancellation.** When the client cancels, the bridge cancels the site's request with `notifications/cancelled` (the SDK does this when the request's signal aborts), for every site of a fan-out.
- **Log messages.** The bridge declares `logging` to the client. A level the client sets with `logging/setLevel` is passed to the active sites that support logging. Site messages are passed on with `logger` set to `<agent>/<site>`, `data` limited to 16 KiB and at most 20 messages per second per site. Without a level set, nothing is passed on.
- **Tool list changes.** On `notifications/tools/list_changed` from a site, the bridge lists that site's tools again, updates the cache, and, if the forwarded tools changed, sends its own `tools/list_changed`. Several changes within 2 seconds are combined into one. Same for prompts and resources (step 4).

## 3. Requests from a site during a call

A site can send requests to its client while a call runs. The bridge relays them to the client as part of the client's own request, so the client shows them in the context of what the user asked. Requests from a site outside a call are refused: the user would see a question with no context.

- **Elicitation, form mode.** Relayed with `elicitation/create` when the client supports it. The message is prefixed with who asks: "Agent mon, site prod-eu asks: …". The form schema is passed as it is (MCP restricts it to flat primitive fields). The user's answer goes back to the site only.
- **Elicitation, URL mode.** Relayed when the client supports URL mode, with the same prefix; the client shows the URL and its host. Sites use this for their own sign-ins to third parties, which the bridge never sees.
- **Sampling.** A site asking the client's model for a completion. It is relayed only when the client supports sampling **and** the agent opts in with `"relay": { "sampling": true }`, because it lets a remote server put text in front of the user's model. `includeContext` is set to `none`: the bridge's context is not the site's to ask for. Tools in a sampling request are passed only if the client declares sampling with tools.
- **Roots.** Not relayed, and not declared to sites: a remote server has no use for the user's local folders.

**Several sites asking at once.** In a fan-out, requests to the user are queued and asked one at a time, each labelled with its site. If the user declines or cancels one, only that site's request gets the answer; the others continue.

**Bridge questions first.** The bridge's own questions (which site, fan-out confirmation, sign-in) come before any call starts, so they never interleave with a site's.

## 4. Resources, prompts and completions

An agent forwards these only when it opts in with `"relay": { "resources": true, "prompts": true }`. Without that, nothing changes in what the client sees. They cost no model context until used: clients list resources and prompts for the user, not the model.

**Resource URIs** are rewritten as `a2a-bridge://<agent>/<site>/<upstream URI>`, with the upstream URI appended as it is. The bridge finds the site from the first two segments and passes the rest to the site unchanged. This also works for resource templates: `grafana://dashboards/{uid}` from site `prod-eu` of agent `mon` becomes `a2a-bridge://mon/prod-eu/grafana://dashboards/{uid}`, and the client fills in `{uid}` as before.

- `resources/list` and `resources/templates/list` merge the active sites' lists, each entry's `description` prefixed with its site. Lists are paged per site; the bridge's cursor records which site and which page.
- `resources/read` goes to the one site in the URI. Text contents are cleaned and bounded like answer text; binary within the allowlist and size.
- `resources/subscribe` and `unsubscribe` go to that site; `notifications/resources/updated` comes back with the URI rewritten.
- URIs in tool results (embedded resources, resource links) are rewritten the same way, so the client can read them.

**Prompts** are named `<prefix>__<name>`, like tools. For an agent with several sites, each prompt gets a `bridge_site` argument (prompt arguments are strings). Prompt messages enter the conversation as the user's own words, so they are forwarded only with the opt-in, and their text is passed as it is: the user chose the prompt.

**Completions** (`completion/complete`) are routed by the prompt name or resource template URI, with the site from `bridge_site` (if given), the default or only site, or the URI. When the site isn't known, nothing is completed rather than asking the user during typing.

**Interactive UI resources (MCP Apps).** A tool can name a `ui://` resource in its `_meta`, which the client renders as an embedded view. The bridge rewrites that URI so the client reads the view through the bridge, and forwards `text/html` only for these resources, with the server's content security policy metadata passed on. **Open question:** a view calls tools back through the client with the server's own tool names, which the bridge forwards under `<prefix>__` names and with a site argument. Before MCP Apps are forwarded, check with a real client how it addresses those calls, and whether the bridge can map them to the site that served the view. Until then, the views' tools are forwarded as ordinary tools, and the `ui://` link is left out.

**Answer (prototype).** Views go to clients that declare the extension (`"relay": { "apps": "if-declared" }`, the default; `"never"` turns them off); `"always"`, set in the profile or by the user's yes to a question asked once after signing in to an agent with views, also sends them to clients that declare no extensions, since the reference host renders views without declaring it, except clients whose `clientInfo.name` matches the profile file's `terminalClients`. That list lives only in the profile file, since new terminal agents keep appearing; the README has one to start from. The MCP Apps specification (2026-01-26) says the host passes a view's `tools/call` to the server that served the view, with the name the view uses, and rejects calls to tools whose visibility doesn't include `app`. The server is not told the call came from a view. So the bridge either lists the tools a second time under the server's names, visible to views only (one site, the view served as it is), or puts a script in front of the view that renames its calls and adds the site (several sites). The script swaps `window.parent` for a stand-in and makes the host's messages report the stand-in as their source, since the official view library checks `event.source` against the `window.parent` it saved. This was checked in Chromium with a sandboxed cross-origin frame, and against Grafana Cloud's four views. Rendering in a real host (Claude, VS Code) is not checked yet.

## Activation and routing

Everything here follows the router's activation: an inactive site lists no resources and prompts, receives no log level, and has no standing stream. Fan-out applies only to tool calls; resources, prompts and completions always address one site.

## Trust and limits

- Every item from a site is untrusted. Text is delimited; images, audio and binary resources can't be, so they are limited by type and size, and the delimiters around them say where they came from.
- `structuredContent` is passed as JSON and can't carry delimiters. Its text twin stays delimited, and clients treat structured content as data for the model, like a tool's text.
- `text/html` and `image/svg+xml` are only forwarded as MCP Apps views, which the client renders in a sandbox.
- Elicitation and sampling are always labelled with the agent and site, never sent outside a call, and sampling is opt-in per agent.
- Credentials are still only sent to HTTPS endpoints, never across a redirect, and never logged.

## Testing

- Unit tests:
  - content: each type forwarded, the allowlist, per-item and per-result sizes, delimiters around mixed items, neutralised tags in embedded text, `structuredContent` single-site and fan-out, when `outputSchema` is forwarded;
  - the transport's `fetch`: HTTPS check, token renewal on 401, refusing redirects, retries only for safe methods, event size bounds, session expiry;
  - progress mapping, single and fan-out, and its rate limit; cancellation reaching every site; log levels and limits; `list_changed` re-listing and debouncing;
  - elicitation (both modes) and sampling relayed with labels, refused outside a call, refused without client support or opt-in; queuing in a fan-out;
  - URI rewriting both ways, templates, paged merged lists, routing reads and completions, prompts with `bridge_site`.
- Integration test: a fixture MCP server on the SDK, run as two sites, that sends images, embedded resources, structured content, progress, logs, `list_changed`, elicitation and sampling requests, and serves resources and prompts, driven through a real MCP client.

## Plan

Each step ships on its own, in this order:

1. Content in results: no client change needed. About 1–2 days.
2. Moving plain mode to the SDK client with the bridge's `fetch`, then progress, cancellation, logs and list changes. About 2–3 days.
3. Elicitation and sampling relay. About 1–2 days.
4. Resources, prompts and completions. About 3–4 days. MCP Apps after the open question is answered.

## Alternatives considered

- **Passing messages through unchanged.** Rejected: IDs and progress tokens are per session, names from different sites would collide, the bridge's sign-in is per site, and one fan-out request is several site requests.
- **Extending the bridge's own MCP client.** Rejected: it would re-implement what the SDK already does and tests. Kept for A2A over MCP, where it is enough.
- **The SDK's OAuth provider.** Rejected: the bridge's sign-in binds tokens to issuer, token endpoint and site, and already handles renewal; two sign-in paths would drift.
- **Relaying a site's requests outside a call.** Rejected: the user would be asked something with no visible reason.
- **Forwarding `outputSchema` for every tool.** Rejected: a fan-out result can't match it.

## Settings

- `forwardedContent.mimeTypes`: MIME types to forward in addition to the allowlist. Never `text/html` or `image/svg+xml`.
- `relay.sampling`: relay sampling requests from this agent's sites. Default `false`.
- `relay.resources`, `relay.prompts`: forward resources (with completions for templates) and prompts. Default `false`.
