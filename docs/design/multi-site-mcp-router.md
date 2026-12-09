# Design note: a site-aware MCP router

Status: implemented. "Later: forwarding more than text" was done as [its own note](full-mcp-forwarding.md) describes. It builds on [plain MCP mode](plain-mcp-mode.md).

## Problem

Organisations often run several instances of the same MCP server: one per environment or data residency region. For example, a monitoring service with a stage instance, a production instance in the US and a production instance in the EU, each at its own URL, each with its own sign-in.

An MCP client handles this badly today. The user can:

1. connect one instance at a time, and disconnect, reconnect and sign in again to switch;
2. connect a different instance in each client environment, and use only that one there;
3. add every instance as its own connector. The model then sees each tool three times, with nothing but the connector's name to tell them apart.

None of these lets a user ask "errors in the last hour across all production regions" in one session, with one sign-in per instance.

Plain MCP mode already has most of the parts: one sign-in per site, tools merged across sites with a `bridge_site` argument, and tool lists cached per site. What is missing:

- sites that are names with their own URL, not only hostnames filled into a `{site}` template;
- facets (description, aliases, tags) that help the model pick a site from the user's words;
- calling one tool on several sites at once, and combining the results;
- activating only some agents and sites in a given client environment, so the rest cost no context at all.

This is generic MCP routing, unrelated to A2A. It lives in the bridge so that one registered server handles every agent and connector: the README presents it as part of plain MCP mode, not as A2A.

## Named sites

`sites` may be an object of named sites as well as today's list of hostnames:

```json
{
  "agents": {
    "monitoring": {
      "mcpMode": "plain",
      "forwardedTools": { "prefix": "mon" },
      "tags": ["observability"],
      "sites": {
        "stage": {
          "url": "https://monitoring-stage.example.com/api/mcp",
          "description": "Staging, all regions",
          "aliases": ["staging", "test"],
          "tags": ["stage"]
        },
        "prod-us": {
          "url": "https://monitoring-us.example.com/api/mcp",
          "description": "Production, US",
          "aliases": ["us"],
          "tags": ["prod", "us"]
        },
        "prod-eu": {
          "url": "https://monitoring-eu.example.com/api/mcp",
          "description": "Production, EU data residency",
          "aliases": ["eu"],
          "tags": ["prod", "eu"]
        }
      },
      "defaultSite": "prod-eu"
    }
  }
}
```

- **Labels** match `^[a-z0-9][a-z0-9-]{0,31}$`. A label is what the model passes and what the user is asked to choose from. It is never a URL, so a model or a tool argument can't make the bridge send credentials anywhere new.
- **`url`** is the site's MCP server, HTTPS only (http only for loopback, as everywhere). It replaces `mcpTools.url` for that site. An agent whose sites all have a `url` needs no `mcpTools.url`. A site without one uses `mcpTools.url`.
- **`description`** (up to 200 characters), **`aliases`** and **`tags`** are facets for routing. Aliases and tags match `^[a-z0-9][a-z0-9 -]{0,31}$`, compared case-insensitively. An alias may not equal another site's label or alias in the same agent, and the profile is refused if one does.
- **`auth`** may be set per site, overriding the agent's: a different pre-registered `clientId`, scopes, or an API key from its own `A2A_BRIDGE_SECRET_*` variable. Profile secrets still come only from those variables.
- **Agent-level `tags`** apply to every site of the agent.
- **`defaultSite`** is used when a call names no site (see below).
- The list form stays valid, and means what it means today: hostname sites, filled into `{site}` and `{cloudId}`. `siteIdentity` needs hostname sites, so it can't be combined with named sites.

Named sites apply to agents behind an MCP server, in both modes, and to `endpoint` agents. For a native A2A agent with a card, the card names the endpoint, so per-site URLs don't apply.

### Sign-ins

- Each named site keeps its own sign-in, stored as `<agent>@<label>.json`, as hostname sites do today. Renaming a label means signing in again.
- Tokens stay bound to the issuer, token endpoint and site URL they were obtained for. A call to one site never carries another site's token.

## Choosing a site

The bridge never sees the user's prompt; only the model does. So routing happens in the model, and the bridge's job is to describe the sites well and to check what comes back.

- With several active sites, each forwarded tool takes `bridge_site`. Its enum is the labels of the active sites that offer the tool. Its description lists each one with its description, aliases and tags, for example:
  `prod-eu: Production, EU data residency (aliases: eu; tags: prod, eu)`.
- The bridge accepts a label or an alias, and maps an alias to its label before forwarding. The schema lists labels only, to keep it short.
- With one active site, there is no `bridge_site` argument, as today.
- When a call names no site:
  1. with `defaultSite` active, the call goes there, and the result says so;
  2. otherwise the user is asked, as today.
- A failed call is never retried on another site. Sites can differ in data residency, so the user or model must choose any other site explicitly.

## Calling several sites at once

### Which tools can fan out

Any forwarded tool can fan out. Whether a request is a read is decided where the request is understood: by the model, from the user's words. Lookups such as search, query, filter and list are the expected use, and they don't depend on the site or region.

The bridge only guards against running a write several times by mistake:

- If the tool's definition has `readOnlyHint: true`, the fan-out runs at once.
- Otherwise (a tool marked as writing, or not annotated at all), the bridge first asks the user, with MCP elicitation, naming the tool and the sites, for example: "Run `create-annotation` on 3 sites: stage, prod-us, prod-eu?". The call runs only if the user accepts.
- If the client doesn't support elicitation, such a fan-out is refused with a note saying how to allow it.
- The profile can change this with `fanOut`:
  - `"fanOut": { "include": [...] }` lists upstream tools that fan out without asking, for servers that don't annotate their read-only tools;
  - `"fanOut": { "exclude": [...] }` lists tools that never fan out (they get no `bridge_sites` argument);
  - `"fanOut": false` turns fan-out off for the agent.
  Setting both `include` and `exclude` is an error.
- Annotations come from the server, so they are hints. A server that wrongly marks a write as read-only skips the question; a user who doesn't trust a server's hints lists its write tools in `fanOut.exclude`, or sets `"fanOut": false`.

### The argument

With several active sites, tools take a second argument, `bridge_sites`, except those in `fanOut.exclude`. A separate argument keeps each schema simple: one site is a string, several sites an array.

- `bridge_sites` is an array (at least one item) of:
  - site labels or aliases;
  - `tag:<tag>`: every active site with that tag that offers the tool;
  - `all`: every active site that offers the tool.
- `bridge_site` and `bridge_sites` can't both be set. A `bridge_sites` with one site is a plain call.
- The selection is expanded to labels and checked against the sites that offer the tool before anything is sent. A selector that matches no site is an error naming the sites that exist.
- "Search the production sites" becomes `"bridge_sites": ["tag:prod"]`, which runs on prod-us and prod-eu but not on stage.

### Running and combining

- The calls run in parallel, at most 4 at a time per server origin, within one request timeout for the whole fan-out, with the usual limits.
- Sites without a saved sign-in are signed in one at a time, never in parallel, so at most one browser window opens at once. With elicitation, the bridge first asks which of them to sign in to now; a site the user skips gets a section saying so, and the other sites still run.
- The result has one section per site, in profile order, each in its own untrusted-content delimiters and labelled with the site:

  ```
  Ran on 2 sites (tag:prod): prod-us, prod-eu.
  <agent-answer site="prod-us"> ... </agent-answer>
  <agent-answer site="prod-eu"> ... </agent-answer>
  ```

- A site that fails gets a section with its error. The result is `isError` only if every site failed.
- The combined result stays within the usual size limit. Each site gets an equal share, and a section that doesn't fit is cut with a note.
- `structuredContent` is forwarded as text in each site's section, as today. The combined result has no `structuredContent` of its own.
- Cancelling the call cancels every site's call.

## Activation per environment

A client environment (a Claude Code project, a desktop app, an IDE workspace) should load only the agents and sites it needs. Inactive ones register no tools, list nothing at startup and are left out of `list_agents`, so they take no context at all.

### Two environment variables

The bridge decides what to load from two environment variables only. It doesn't try to detect folders, projects or client environments on its own: clients expose those differently or not at all, while every client can give a server environment variables. Setting them, and setting them right, is up to the user or administrator.

- **`A2A_BRIDGE_ENABLED`**: `true` or `false`. With `false`, the bridge loads no agents and registers no tools; the process still runs, at almost no context cost.
- **`A2A_BRIDGE_ENV`**: the name of an environment in the profile.

What to load for each environment is defined in the profile, by the administrator, never in the variables:

```json
{
  "environments": {
    "default": "rovo",
    "payments": "tag:prod, rovo",
    "observability": "mon, !mon:stage"
  }
}
```

An environment is a comma-separated list of selectors:

- `<agent>`: the agent with all its sites;
- `<agent>:<site>`: one site of an agent;
- `tag:<tag>`: every agent or site with that tag;
- `!<selector>`: excludes what the selector matches, after the inclusions.

| `A2A_BRIDGE_ENABLED` | `A2A_BRIDGE_ENV` | What loads |
| --- | --- | --- |
| unset or `true` | unset or empty | The `default` environment. Without one, every agent and site, as today, so existing setups don't change. |
| unset or `true` | a name in `environments` | That environment |
| unset or `true` | `all` | Every agent and site, even with a `default` environment, so a client can keep everything without listing it. `all` is reserved as an environment name. |
| unset or `true` | an unknown name | Nothing. The bridge says so on stderr and in its server instructions, so the model can tell the user. Falling back to the default would hide a typo and load the wrong tools. |
| `false` | ignored | Nothing |
| any other value | ignored | Nothing, with the same notes as an unknown name |

Values are compared case-insensitively. Selectors that match nothing are logged at startup. An agent with no active site is inactive. If the default agent is inactive, the first active A2A agent becomes the default for that run.

### Where the variables are set

The recommended setup: **register the bridge once, at user level, and set the variables per project or environment** without touching that registration.

- In the registration itself, `A2A_BRIDGE_ENABLED=true` (or nothing) makes the bridge active everywhere by default.
- A project or environment overrides it with its client's own settings, when the client passes its environment on to the MCP servers it starts.

Measured with a probe server registered at user level in Claude Code 2.1.332 (CLI):

| Where the variable is set | Reaches the bridge? |
| --- | --- |
| The registration's `env` | Yes |
| The shell that started Claude Code | Yes: servers inherit Claude Code's whole environment |
| A project's `.claude/settings.json` `env`, or `.claude/settings.local.json` | Yes, inherited, and it overrides the shell's value |
| `${VAR:-default}` in the user-level registration | Expanded from the shell only. Values from project settings are applied later and are not seen by the expansion, so don't forward variables this way. |

So in Claude Code, a project turns the bridge off or picks its environment with `.claude/settings.json`:

```json
{ "env": { "A2A_BRIDGE_ENV": "payments" } }
```

The probe also saw, for reference: the server's working folder is the project folder, `CLAUDE_PROJECT_DIR` is set, and Claude Code answers `roots/list` with the project folder. The bridge doesn't use them (above).

Other clients are not measured yet. Where a client doesn't pass its environment on, the variables go into the bridge's registration in that client's per-project config instead (`.cursor/mcp.json`, `.vscode/mcp.json`, and so on), and in single-list apps (Claude Desktop, Windsurf) the environment is the whole app. Clients that only connect to remote MCP servers can't start the bridge at all.

### Claude Desktop's chat (the Claude tab)

The conversation runs in the cloud, but local MCP servers from `claude_desktop_config.json` run on the user's machine, started by the app. So the bridge has environment variables there too: those in its registration's `env` block. Variables from a shell profile don't reach it, because apps started from the Dock or Finder don't read one.

Measured with the probe in `claude_desktop_config.json`, on macOS:

- The server gets only its registration's `env` and a minimal set: `HOME`, `LOGNAME`, `PATH`, `SHELL`, `USER` and `__CF_USER_TEXT_ENCODING`. Nothing from the shell or the app's own environment.
- Its working folder is `/`, and it is offered no roots (an empty `roots/list`), so there is no folder to go by either.
- The app starts the server **twice**, as two processes with the same `env`: one for chat (client `claude-ai`) and one for its local agent mode (client `local-agent-mode-<server name>`, which also declares roots). Both bridges load the same environment and share the credential and tool cache files, which already use atomic writes and a cross-process lock.
- Both declare the MCP Apps UI extension (`text/html;profile=mcp-app`), which matters for [forwarding views](full-mcp-forwarding.md).

- With nothing set, the profile's `default` environment loads, or every agent if there is none.
- `"A2A_BRIDGE_ENV": "<name>"` in the registration chooses another. Put the name of an environment there, not a list of selectors: what it contains stays in the profile.
- The app starts one bridge for all chats, until it restarts. Chats and Claude projects can't choose differently.
- For a choice per chat, register the bridge more than once under different names with different `A2A_BRIDGE_ENV` values (`a2a-work`, `a2a-observability`), and turn on the one a chat needs in its connector menu. Their environments should not overlap.
- Later, as a desktop extension (`.mcpb`), the environment can be a setting in the app's extension settings instead of JSON.

Claude in a browser or on mobile can't start local servers, so the bridge isn't available there.

### Using the bridge or other connectors, not both

The bridge sits beside other MCP servers and can't see them (see below), so this is a recommendation, not something it enforces:

- Register only the bridge at user level.
- A project may add other servers for services the bridge doesn't route, with the bridge still enabled.
- A project that wants a service's direct connector instead of the bridge's route sets `A2A_BRIDGE_ENABLED=false`, or uses an environment that leaves that agent out. Never load the same service both ways: the model would see two tool sets for it.

### Telling the model which environment is active

The bridge's server instructions name the active environment and, by name only, the others in the profile: "Environment: payments (A2A_BRIDGE_ENV). Other environments in the profile: default, observability." That costs a few dozen tokens. When the user asks for something the active tools don't cover, the model can then ask whether the session runs in the expected environment. The bridge can't notice this itself: it never sees prompts that don't reach its tools.

### Why environment variables only

- **Every client has them.** Project folders, workspace roots and named environments exist in some clients and not in others, or can't be read by a server.
- **A project file** (`.a2a-bridge.json`) could be written by anyone who can commit to a repository. Variables sit in the user's own client settings.
- **Detecting the folder** (working folder or MCP roots) works in Claude Code, as measured, but not everywhere, and it would make the same profile behave differently per client. It can be added later as an opt-in if needed.

## In the MCP client

### What the bridge is to the client

The bridge is an MCP server: a local process the client starts and talks to over stdio. It is not a plugin, skill or model setting, although a plugin or desktop extension can package it.

1. When a session starts, the client starts the bridge, reads its tool list and its server instructions, and gives both to the model, next to the tools of every other connector, plugin and skill.
2. On each turn the model picks tools from that combined list by name and description. The bridge isn't asked; it only describes its own tools.
3. When the model calls a bridge tool, the client sends the call to the bridge, which forwards it to the site's server (or A2A agent) and returns the delimited result.

So the bridge sits beside other connectors, not in front of them: it can't see, route or block calls to tools it doesn't serve.

### When the same server is also connected directly

If a monitoring connector is registered directly and through the bridge, the model sees two tool sets for the same service:

| Request | Direct connector only | Bridge only | Both |
| --- | --- | --- | --- |
| One instance | Works, for the instance it is connected to | Works, for any active site | The model picks either set; the result depends on the wording |
| Several instances, one sign-in each | Not possible in one session | `bridge_sites` | Only if the model happens to pick the bridge |
| Context cost | One tool set | One tool set | Two tool sets |

The recommendation stays the one for plain mode: register only the bridge for services it routes, and turn the direct connector off in that environment (the client's connector toggle or its MCP settings). In Claude Code, a permission rule that denies the direct server's tools at least blocks calls to them.

### Server instructions

MCP lets a server send instructions, which clients add to the model's context. The bridge already uses them to say which agents exist and that their answers are data.

- A profile may add a short `instructions` text per agent (up to 500 characters), written by the user, for example: "For monitoring questions, use the `mon__` tools; name the region with `bridge_site` or `bridge_sites`."
- The bridge will not tell the model to ignore other servers, plugins or skills. Such a text reaches the model as a server's words, not the user's. Models are rightly wary of a tool server that asks to suppress other tools, and the client and user may have their own reasons to use them.
- A preference that should outrank tool descriptions belongs in the user's own instructions, for example a project's `CLAUDE.md`: "Use the a2a bridge for monitoring, not the direct connector."
- The dependable way to keep the model off a duplicate connector is not to load it, as above.

## Adding a site and signing in

Nobody has to run a terminal command to sign in. Today a sign-in starts on the first call that needs it (or `<prefix>__connect`): the bridge opens the site's sign-in page in the browser, and the token is saved for that site. That stays.

What needs a better flow is adding a site, which today means editing the profile file. Both ways below are part of the first implementation, and they combine: an administrator ships the agents and the usual sites, and each user adds or removes sites from the chat.

1. **An administrator ships the profile.** For an organisation, the agents, sites, facets and tags are the same for everyone. One profile file is written once and distributed with the user's other configuration (or packaged with the bridge in a plugin or desktop extension). Users then only sign in to each site, in the browser, the first time they use it.
2. **`add_site` from the chat, confirmed by the user.** A bridge tool that adds a named site to an existing plain-mode agent: label, URL, description, aliases, tags. The model fills it from the user's request ("add our EU monitoring at https://..."). The bridge then:
   - checks the URL (HTTPS, a public host) and that the label and aliases are free in that agent, the administrator's sites included;
   - asks the user with elicitation, showing exactly what will be written: "Add site prod-eu, https://monitoring-eu.example.com/api/mcp, to agent mon?";
   - writes the site only if the user accepts, then lists the site's tools, which opens the browser sign-in;
   - announces the changed tool list (`notifications/tools/list_changed`), so the new site appears in `bridge_site` without a restart.
3. **`remove_site` from the chat**, with the same confirmation, removes a site the user added and its saved sign-in.

**Where chat-added sites live.** Not in the administrator's profile file, which may be shared, read-only or replaced by the next update. The bridge keeps them in its own file, `<configDir>/user-sites.json` (owner-only permissions, like the credentials), keyed by agent, and merges them into the profile at startup:

- a user site can't replace or shadow an administrator's site: same label or alias is refused;
- an administrator's site can't be removed from the chat. `remove_site` on one says so and offers what the user can do: sign out of it (its saved sign-in is deleted), or use an environment that leaves it out (`!mon:stage`);
- an agent the administrator removes takes its user sites with it: they stay in the file but are ignored, with a note on stderr;
- an administrator can turn chat-added sites off for an agent with `"userSites": false`, for example where every instance must be approved centrally.

**What the chat can't change.** `add_site` and `remove_site` can't add or remove agents, change auth settings (client IDs, scopes, API keys) or set secrets; those stay in the profile file and `A2A_BRIDGE_SECRET_*` variables. A user site uses its agent's auth settings, but a credential the profile sets up (a header secret, or OAuth with a client, endpoints or a resource) goes only to an origin the profile names: its URLs, its own sites or `allowedOrigins`. Elsewhere such a site is refused, so a tool argument can't send the agent's credentials to a new server. With OAuth by discovery and dynamic registration, any https server can be added: signing in to it is a new sign-in. The URL must be written exactly as it is used, and the confirmation names the host and the credential.

**Without elicitation**, neither tool is offered: a model must not change where the user signs in without the user seeing it. In such clients the user edits `user-sites.json` or the profile file.

4. **The CLI** keeps `login`, `logout` and `agents`, and gains `sites add` and `sites remove` with the same checks, for those who prefer a terminal and for scripted setups. No flow requires it.

## Trust and limits

- Labels, aliases and tags come from the user's profile, never from a server or the model. The model chooses among them; it can't add to them.
- Every existing invariant holds: HTTPS only, no redirects on POST, bounded responses, tokens bound per site, nothing logs a token, results delimited as untrusted.
- Fan-out is bounded: at most 4 calls at a time per server, at most 10 sites per call, and one request timeout in all.
- No silent fallback from one site to another.

## Testing

- Unit tests:
  - the named-site schema: labels, URLs, alias and tag rules, alias collisions, the error for `siteIdentity` with named sites, per-site `auth`;
  - alias resolution, and `defaultSite` with and without activation;
  - `bridge_site` descriptions with facets;
  - fan-out guard: no question for `readOnlyHint: true` or `fanOut.include`; a question otherwise, run on accept, refused on decline or without elicitation; no `bridge_sites` with `fanOut.exclude` or `false`;
  - `bridge_sites` expansion for labels, aliases, `tag:` and `all`; the errors for an unknown selector and for both arguments set;
  - combined results: sections, errors per site, `isError` only when all fail, the size share, a site without a sign-in;
  - `add_site` and `remove_site`: checks, the confirmation, `user-sites.json` written only on accept and with owner-only permissions, collisions with administrator sites, refusing to remove an administrator site, `userSites: false`, `tools/list_changed` sent, not offered without elicitation;
  - sequential sign-in during a fan-out, with sites skipped by the user;
  - `A2A_BRIDGE_ENABLED` and `A2A_BRIDGE_ENV`: every row of the table, case-insensitivity, the `default` environment and its absence, selector matching (agent, `agent:site`, `tag:`, `!`), unknown selectors, an inactive default agent, the environment named in the server instructions.
- Integration test: three fixture MCP servers as stage, prod-us and prod-eu of one agent, through a real MCP client:
  - a single-site call by label and by alias;
  - a fan-out with `tag:prod`;
  - one site failing during a fan-out;
  - activation that hides stage, so its tools and sign-in never load.

## Later: forwarding more than text

Plain mode forwards text only: other content is dropped with a note, and only tool calls are forwarded. That was right for an experimental bridge to Rovo agents. As a general router it means some connectors can't be fully used through the bridge; a monitoring server's panel images and rendered views, for example, are lost. The router doesn't depend on this, so it is a separate track, planned in [its own design note](full-mcp-forwarding.md). The outline:

1. **All content types in tool results:** images, audio, embedded resources (text and binary) and resource links, plus `structuredContent`. Text stays inside the `<agent-answer>` delimiters; binary content passes through with a MIME allowlist and per-item and per-result size bounds; in a fan-out, each item is labelled with its site. `outputSchema` is not forwarded, because a fan-out result can't match it; `structuredContent` is, keyed by site in a fan-out.
2. **Flows during a call:** progress notifications, cancellation (`notifications/cancelled` upstream, not only an aborted request), log messages, and `tools/list_changed` from a site.
3. **Requests from a site to the client during a call:** elicitation (form and URL mode) and sampling, relayed only when the client supports them, labelled with the agent and site that asks, and opt-in per agent for sampling. Roots are not relayed: a remote server has no use for the user's local folders.
4. **The other primitives:** resources (list, read, templates, subscriptions), prompts and completions, with names and URIs namespaced per agent and site, so that resource links in results keep working. This is also what interactive UI resources (MCP Apps) need.

**A relay, not a re-implementation.** Payloads (content, schemas, elicitation forms, sampling messages, progress values) pass through as they are; the bridge doesn't interpret them. Messages can't be passed through entirely unchanged, though, because the bridge sits between two separate sessions: one with the client over stdio, and one per site over HTTP with the bridge's own sign-in. What the bridge has to do is small and the same for every message type:

- **map identifiers** between the two sides: request IDs, progress tokens, and the ID named in a cancellation;
- **route by name:** strip `<prefix>__` from tool and prompt names and the agent and site from resource URIs to find the site, and add them back on the way out, so that names from different sites don't collide;
- **mirror capabilities:** tell each site that the bridge supports elicitation or sampling only if the client does;
- **fan out:** send one request to several sites, label what comes back with the site, and combine the final results.

A message the bridge has no routing rule for can't be forwarded: it would not know which site it is for. So new MCP methods are added as they appear, each as a routing rule rather than an implementation. Single-site calls are close to transparent; only fan-out needs more than routing, as above.

This needs the bridge's MCP client to read requests and notifications from a call's stream and answer them. The choice is between extending today's small client and moving to the SDK's client and server plumbing with the bridge's own `fetch` (HTTPS checks, no redirects on POST, size bounds); [the forwarding note](full-mcp-forwarding.md) chooses the SDK client.

## Alternatives considered

- **A separate router tool, outside the bridge.** Rejected for now: it would duplicate sign-in, token binding and the MCP client code, and users would again register two servers. The code can be split out later if it grows apart from A2A.
- **One agent per instance**, as today. Rejected: the model sees every tool once per instance, and fan-out is impossible.
- **Tool names per site** (`<prefix>__<site>__<tool>`). Rejected, as in plain mode: names get too long and the tool list grows with every site.
- **Routing in the bridge from keywords.** Rejected: the bridge doesn't see the prompt. The model routes; the bridge describes and checks.
- **One argument for one or several sites.** Rejected: some clients handle a string-or-array schema poorly.
- **Fan-out only for tools marked read-only.** Rejected: many servers don't annotate their tools, so most lookups couldn't fan out. A confirmation guards the rest.
- **Retrying a failed call on another site.** Rejected: sites can differ in data residency and environment.

## Settings

- `sites`: a list of hostnames (today), or an object of named sites `{ url?, description?, aliases?, tags?, auth? }`.
- `tags`: agent-level tags.
- `defaultSite`: the site for calls that name none.
- `instructions`: a short user-written note per agent, added to the bridge's server instructions.
- `fanOut`: `false`, or `{ include? | exclude? }`: which tools fan out without asking, or never. Only with `"mcpMode": "plain"`.
- `userSites`: `false` to refuse sites added from the chat or the CLI for this agent. Default `true`.
- `<configDir>/user-sites.json`: sites the user added, merged into the profile.
- `environments`: named selector lists in the profile, including `default`.
- `A2A_BRIDGE_ENABLED`: `false` loads nothing. Default `true`.
- `A2A_BRIDGE_ENV`: the environment to load. Default `default`.
