# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.10.0] - 2026-12-10

### Added

- Environments can say what they are for and build on each other. In the object form, `"description"` (up to 500 characters) is shown by `ptc agents` and named in the server instructions (on one line; other environments' descriptions cut to 100 characters), and `"extends": "<environment>"` starts from that environment's selectors and own instances, adding its own selectors after them (so `!x` can drop what the parent selects) and replacing its instances; a parent's instance of a local server is not inherited when the environment leaves that server out or picks a named instance of it. Loops, unknown parents and chains deeper than 10 are refused. `ptc agents` now lists the environments.

### Changed

- The profile file's entries are now called integrations: A2A agents, remote MCP servers and local MCP servers. The key is `"integrations"`, the default file `integrations.json`, and the commands `ptc integrations` and `integrations add`. Nothing breaks: `"agents"` is still read (one of the two per file), `agents.json` is still used while there is no `integrations.json`, `ptc agents` and `agents add` still work, and the CLI writes the key a file already has. The A2A tools (`ask_agent`, `list_agents`, …) keep their names. Sign-ins are stored by entry name and need no migration.
- The README explains integrations and how they connect, replacing "Why a bridge" and "Three ways to reach an agent". "Agent" now means an A2A agent and "integration" any entry. The profile-file chapter is grouped into A2A agents, plain MCP mode (remote and local servers), environments and callback URLs, and its example adds an MCP server and a local server.
- Messages about MCP server integrations no longer call them agents: forwarded tool and prompt descriptions, the questions about tool limits and views, profile, site and sign-in errors (`Integration "x"`), site questions ("Integration mon, site eu asks: …"), `add_site` and `remove_site`, and credential checks. The `<agent-answer>` delimiters and the `agent:` metadata line are unchanged. The extension's and plugin's logging setting is now titled "Log requests".
- Results of forwarded MCP tools (plain mode) are delimited by `<tool-result>` tags instead of `<agent-answer>`, and their metadata names the `integration:` instead of the `agent:`. A2A answers, native or over MCP, keep `<agent-answer>` and `agent:`. Text inside either block can no longer open or close a block of the other kind.
- In the code, the profile entry type, the profiles map and the plain-mode server class are named for integrations and forwarded MCP servers (`Integration`, `profiles.integrations`, `ForwardedMcpServer`).

## [0.9.0] - 2026-12-09

### Added

- Placeholders in a local server's `args`, `env` and `cwd`: `${workspaceFolder}` (the client's first `file:` root that isn't the whole disk, the home folder or a network share), `${NAME}` and `${NAME:-fallback}` from Pro-Tool-Call's environment, and `$${` for a literal `${`. A value whose placeholder is unset is left out, with a note in the log. `PTC_SECRET_*` can't be used in placeholders, a fallback can't hold another placeholder, and the log shows the command line as written.
- `"logPayloads": true` at the top level of the profile file turns on request logging, like `PTC_LOG_PAYLOADS=1`, for every client that reads the file. Either one turns it on, so the extension's or the plugin's unticked box doesn't override the file. The log says at startup when request logging is on, and which setting turned it on.
- The README says when to install the Claude Desktop extension and when the Claude Code plugin, and how to keep their settings in the profile file instead of in each of them.
- `ptc claude-connectors hide|show|status` hides the connectors of your claude.ai account from new Claude Code sessions (`ENABLE_CLAUDEAI_MCP_SERVERS=false` in Claude Code's `settings.json`) and enables the Pro-Tool-Call plugin from this repository's marketplace, or shows them and disables the plugin. Only those two entries of the file change.
- The Claude Code plugin hides the claude.ai connectors while it is enabled: a SessionStart hook sets the variable if it isn't set, and says whether this session or the next one is the first without them.

### Changed

- Site names on wildcard DNS services (`nip.io`, `sslip.io`, `lvh.me` and the like) are refused in every form, including hex and IPv6 ones, not only dotted or dashed addresses.
- `list_agents` shows the warning for Atlassian sign-ins without `"siteIdentity"` under the agent, not only the startup log.
- The plugin declares its icon in `plugin.json`, for its listing in Anthropic's plugin directory.

## [0.8.0] - 2026-12-09

### Added

- `PTC_ENV=all` (the Environment setting `all` in the extension and the plugin) loads every agent and site in the profile, even when it defines a `default` environment, without listing them in an environment. `all` is reserved: a profile that defines an environment with that name is refused, and `pro-tool-call agents` shows the local servers it runs.
- A plugin marketplace in this repository: `/plugin install pro-tool-call --marketplace kelemen-marton/pro-tool-call` installs Pro-Tool-Call as a Claude Code (and Cowork) plugin that runs `npx -y pro-tool-call@<version>` with the extension's settings, and updates with each release.

## [0.7.0] - 2026-12-08

### Added

- `agents add <agent> … -- <command> [args…]` and `instances add <agent> (<name> | --environment <env>) … [-- args…]` write local servers and their instances into the profile file: the change is checked with the server's schema, shown, and written after confirmation (or `--yes`), with the previous file kept as `.bak` and its mode kept. They refuse a profile file you don't own and an existing name without `--replace`. `agents list` is another name for `agents`.
- Local servers that keep failing start again after 1, 2, 4 and 8 seconds, and after 5 failures within 10 minutes stay stopped until Pro-Tool-Call restarts, their tools answering with the reason. With `"relay": { "roots": true }`, a local server gets the client's roots and their changes. On Windows, batch files such as `npx.cmd` run through `cmd.exe` with every argument escaped. SECURITY.md describes local servers.
- Local MCP servers run: Pro-Tool-Call starts each local server the loaded environment selects, over stdio with only its own environment, lists and relays its tools like a remote server's (cached list, connect tool until listed), and stops it with everything it started (its process group; `taskkill /T` on Windows). stdout messages are bounded at 32 MiB, stderr goes to the log with the agent's name at most 20 lines a second, and a server that exits starts again on the next call. `list_agents` shows each local server's command line.
- A Claude Desktop extension: each GitHub release has `pro-tool-call-<version>.mcpb` attached. Installed from it, Claude Desktop shows the server as Pro-Tool-Call with its icon, runs the bundled server without `npx`, and offers settings for the profile file, the environment and request logging. `npm run pack:mcpb` builds it.
- Profiles can describe local MCP servers: a plain-mode agent with `mcpTools.command` (plus `args`, `env`, `secretEnv`, `cwd`) instead of a URL, with named `instances` and environments that select one (`agent:instance`) or define their own (`{ "select": …, "instances": … }`). They load only from a profile file only you can change (on Windows, with `PTC_LOCAL_SERVERS=1`), and `pro-tool-call agents` shows each environment's command line.

### Changed

- `list_agents` says it lists every kind of agent (A2A agents, forwarded MCP servers, local servers) and never starts a server; a local server's connect tool says it runs only the program the profile file names, and why it fails when it does. Tool descriptions scored with TDQS: every tool A.
- A setting whose value is an unfilled extension option (`${user_config.<key>}`) counts as unset, like an empty one.
- Tool and argument descriptions, tool results, errors, the sign-in page and log lines no longer call the server "the bridge": they say Pro-Tool-Call, or need no name (for example, `bridge_site` is "Site to run the tool on (added by Pro-Tool-Call)"). Argument names, URIs and other identifiers are unchanged.

## [0.6.1] - 2026-12-08

### Changed

- The README shows the Glama score badge again, linking to the renamed listing.
- `branding/` holds only the icon (`icon.svg` and `icon.png`); its generator and the old M2A icon are no longer kept in this repository.

## [0.6.0] - 2026-12-08

### Changed

- Renamed to **Pro-Tool-Call**: the npm package is `pro-tool-call`, with the commands `pro-tool-call` and `ptc`, and the MCP Registry entry is `io.github.kelemen-marton/pro-tool-call`. Nothing breaks on upgrade:
  - `a2a-bridge-for-mcp-clients` becomes a thin, deprecated package that runs `pro-tool-call` and keeps the `a2a-bridge` command;
  - environment variables are `PTC_*`, and each `A2A_BRIDGE_*` one is still read when its `PTC_*` one isn't set; secrets may be named `PTC_SECRET_*` or `A2A_BRIDGE_SECRET_*`;
  - the config folder is `~/.config/pro-tool-call`, and `~/.config/a2a-bridge-for-mcp-clients` is used while the new one doesn't exist (the log says so);
  - tool names, the `a2a-bridge://` and `ui://a2a-bridge/` URIs, the MCP tools binding extension URI and the callback port are unchanged.
- A new icon, a `ptc` monogram in which the t crossbar is the wire into a hub that fans out as the c. It lives in the new `branding/` folder, which replaces `assets/`, with `make_icon.py`, which generates `icon.svg` and `icon.png`. The old M2A icon is kept there as `m2a-icon.svg` and `m2a-icon.png`.
- The README and the package description call the project a local agentic gateway.
- The README leads with what sets the project apart: many sites per server, A2A and plain MCP behind one connection, and local, safe defaults.

## [0.5.0] - 2026-12-07

### Added

- `a2a-bridge init` writes a starter profile file: the Rovo agent the bridge runs without one, and the `terminalClients` list. It never overwrites an existing file, and the bridge still never writes the profile file on its own; without one, it now says in its log that only Rovo is loaded.
- MCP Apps views in plain mode, a prototype: by default (`"relay": { "apps": "if-declared" }`, or `"never"` to turn them off), a client that declares the MCP Apps extension gets a tool's `ui://` view through the bridge. With one site the view is served as it is, and the tools it may call are listed again under the server's names for views only; with several sites a script in front of the view routes its calls to the site it was opened for. Views are never listed as resources, and tools meant only for views are forwarded only when views are. `"apps": "always"` also forwards views to clients that don't declare the extension, such as the MCP Apps reference host, except terminal clients, which only the profile file's `terminalClients` lists (by part of `clientInfo.name`; the README has a list to start from). With `apps` unset or `"if-declared"`, the user is asked once, after signing in to an agent whose server offers views, whether to make it `"always"`; the answer is kept per agent.
- Plain MCP mode forwards up to 256 tools per agent, instead of 100. When a server lists more, the user is asked, with each left-out tool on its own line, whether to forward them all; the answer is kept per agent. `forwardedTools.max` sets the limit in the profile instead. No agent forwards more than 1,024 tools.

- Named sites for plain MCP mode: `sites` may be an object of sites, each with its own `url`, `description`, `aliases`, `tags` and `auth`. `bridge_site` lists the sites with these facets and accepts aliases; `defaultSite` takes calls that name no site. See the README and `docs/design/multi-site-mcp-router.md`.
- Environments: the profile's `environments` name lists of agents and sites (`<agent>`, `<agent>:<site>`, `tag:<tag>`, `!<selector>`); `A2A_BRIDGE_ENV` chooses one and `A2A_BRIDGE_ENABLED=false` loads nothing. Inactive agents and sites register no tools. The server instructions name the active environment.
- Fan-out: in plain MCP mode with several sites, `bridge_sites` runs a tool on several sites at once (labels, aliases, `tag:<tag>`, `all`), in parallel, with one delimited section per site. Tools not marked read-only run only after the user confirms; `fanOut` lists tools that run without asking or never, or turns it off. Sites without a sign-in are signed in one at a time.
- Plain MCP mode forwards more than text (step 1 of `docs/design/full-mcp-forwarding.md`):
  - images, audio and embedded resources, between the untrusted-content delimiters in the server's order;
  - only allowlisted types: raster images, common audio formats, and PDF for embedded files. `forwardedContent.mimeTypes` adds types, never `text/html` or `image/svg+xml`;
  - at most 4 MiB per item and 8 MiB per result, shared between sites in a fan-out;
  - structured content as it is (keyed by site in a fan-out), up to 1 MiB;
  - output schemas, for tools that can't fan out;
  - resource links, as a line of text.

  What is left out is named with the reason.
- Plain MCP mode relays what a site sends during and between calls (step 2 of `docs/design/full-mcp-forwarding.md`):
  - **Progress**, with the client's token and at most 10 updates a second. A fan-out reports progress as finished sites out of all of them.
  - **Cancellation**, which reaches every site of a call.
  - **Log messages**, once the client sets a level: labelled `<agent>/<site>`, bounded and rate-limited. The bridge now declares `logging`.
  - **Tool list changes**: the site's tools are listed again and the client is told.
- Plain MCP mode passes a site's requests to the client during a call (step 3 of `docs/design/full-mcp-forwarding.md`):
  - **Questions to the user** (elicitation, form and URL mode), labelled with the agent and site and asked one at a time. URLs must be https. A call waiting for the user doesn't time out.
  - **Requests for the client's model** (sampling), only for agents with `"relay": { "sampling": true }`. They ask for no context, and the system prompt names the source.
- Plain MCP mode forwards resources, prompts and completions for agents with `"relay": { "resources": true, "prompts": true }` (step 4 of `docs/design/full-mcp-forwarding.md`):
  - **Resources** and templates under `a2a-bridge://<agent>/<site>/<site URI>`, labelled with their site, with reads held to the content rules of tool results and subscriptions passed through. Resource links in tool results become readable links.
  - **Prompts** as `<prefix>__<name>`, with a `bridge_site` argument for agents with several sites.
  - **Completions** routed to the prompt's or template's site.

  MCP Apps (`ui://` views) aren't forwarded yet.

  Sites are told only what the client supports, and requests outside a call are refused. Tool lists at startup now wait until the client has connected, so sites learn what it supports.
- `instructions`: a short note per agent from the user, added to the server instructions. Agent-level `tags`.
- Adding sites: `add_site` and `remove_site` let the user add and remove named sites of a plain-mode agent from the chat, after confirming (offered only to clients with elicitation), and the `sites add` / `sites remove` commands do the same from the command line. Added sites are kept in their own file (`A2A_BRIDGE_USER_SITES`), never in the profile file, are checked like the profile's sites, and can't shadow them. `"userSites": false` refuses them.

### Fixed

- At startup, a site listed live while its cached list was still being read keeps the live list.
- When the hourly card refresh replaces a site's connection, the site is listed again on the new one, so its list changes and log messages keep coming.
- Tools only views call say so in their description.

### Changed

- Plain MCP mode talks to each site with the MCP SDK's client (Streamable HTTP, with a standing stream between calls) through the bridge's own `fetch`. The `fetch` keeps the bridge's HTTPS-only rule, sign-in, no redirects, size limits and retries for requests that are safe to repeat. A2A over MCP tools keeps its own client.

- Tool descriptions say when to use each tool and which tool to use instead, what each parameter is for, what the tool changes (and may sign in), and what it returns. Scored with TDQS (spec 1.3, hosted): overall A (4.7), every tool A, no dimension below 4.
- Performance (from a review of the unreleased changes and the rest of the code):
  - Tool list changes are announced once per burst (one `tools/list_changed`, not one per tool), so clients list the tools once when a site's tools arrive.
  - With more than 3 sites, `bridge_site` no longer repeats every site's description in every tool: the server instructions describe the sites, and each tool lists their labels.
  - A fan-out checks its sites' sign-ins side by side, runs at most 4 calls at a time per server rather than 4 in all, and ends within one request timeout, reporting slower sites as timed out. Space a short answer leaves unused goes to longer ones.
  - Stream events are parsed in linear time; a long event in small chunks took up to a second.
  - Agent text is cleaned only up to the part that is shown.
  - Tool definitions are cleaned once per list, and a site's tool cache is rewritten only when its list changed.
  - `list_agent_tasks` refreshes up to 4 tasks at a time and saves them in one write.
  - Output schemas of a site's tools are compiled when a result is checked, once per distinct schema, not on every tool list (1,024 tools blocked for 200 ms per list and kept 6 MB each time).
  - Forwarded prompts are listed from all sites side by side, each within 15 seconds, so a slow or hung site no longer holds up `prompts/list`; the same deadline applies to connecting for a page of resources.
  - Event streams from sites are bounded line by line with the native search, not byte by byte.
  - Large structured content is serialized once, and shown as compact JSON when it is too long to show indented.
  - Agent cards and authorization server metadata are fetched once for all sites of an agent within the card TTL. The hourly refresh keeps the current connection (and its MCP session) when nothing changed, and is skipped for named sites, which have no card.

### Security

- A client passes a view's requests to the bridge like the model's, so a view can read every forwarded resource and call its agent's tools on every site. An agent's views are now held back, with a log line, while another agent forwards resources or while it has a user-added site on an origin its profile doesn't name; `"relay": { "apps": "always" }` in its profile forwards them anyway.
- Views can't take the bridge's tool names or another agent's: a server's own tool names listed again for its views never include `add_site`, `remove_site`, the A2A tools or a name with `__`, whatever registers first.
- An added site takes its agent's header secret or OAuth client only on an origin the profile names (its URLs, its own sites, `allowedOrigins`); elsewhere it is refused when added and again before connecting.
- An added site's URL must be plain ASCII and unchanged by the URL parser, so the confirmation can't show one host while the bridge connects to another. The confirmation names the server's host and the credential it gets. Site descriptions are one line of text.

## [0.4.0] - 2026-12-04

### Added

- Plain MCP mode: with `"mcpMode": "plain"`, an agent behind an MCP server has its own tools forwarded to the client as `<prefix>__<tool>`, instead of being reached through A2A over its tools. `forwardedTools` sets an `include` or `exclude` list and the prefix. The A2A tools a server also offers are hidden, at most 100 tools per agent are forwarded, descriptions and schemas are bounded, and results are forwarded as delimited text only, with other content dropped and noted. With several sites, each tool takes a `bridge_site` argument listing the sites that offer it. Tool lists are cached and refreshed at startup without a browser sign-in; until then a `<prefix>__connect` tool signs in and lists them. See the README and `docs/design/plain-mcp-mode.md`.
- `mcpTools.url` may contain `{site}` (and with `siteIdentity`, `{cloudId}`), filled for each site as in `endpoint`, so each site can have its own MCP server.
- The README explains why the bridge exists, the three use cases (native A2A, A2A over MCP, plain MCP), and recommends registering only the bridge with a client.

### Changed

- The A2A tools list only agents in A2A mode, and are left out when every agent is in plain mode.

## [0.3.1] - 2026-12-04

### Changed

- A saved sign-in is moved between site names only under both sites' locks, taken in one order, and never over a sign-in that already exists for the target.
- A sign-in confirmed for a site name the profile still lists stays with that name; it is not moved to another name of the same site on each use.
- Startup logs a warning for each profile that signs in with Atlassian without `"siteIdentity": "atlassian"`, naming the fix.
### Security

- Site names with an IPv4 address written with dots or dashes (such as `10.0.0.1.nip.io` or `10-0-0-1.sslip.io`) are refused, as IP literals are.
- A url profile's card cannot name a JSON-RPC endpoint or MCP server on another origin than its url unless the profile lists that origin in `allowedOrigins`; otherwise the connection is refused before any credential is sent.

## [0.3.0] - 2026-12-04

### Added

- `get_agent_task` takes `history: true` to show the task's messages, oldest first, as the agent keeps them (`history`, or the A2A 1.1 `timeline`): the newest 50, each cut at 4,000 characters, and together with the answer within one answer's 100k-character limit (the oldest messages are dropped first). Agents that keep their questions and replies only in the task's status, not in its history (A2A allows both), still show their side: the current status message is added as the latest turn, labelled `[agent, current status #tag]`, unless it is already in the history. Earlier status messages are gone at the agent and are not stored by the bridge. Messages are marked as agent output like answers, and labelled `[user #tag]` or `[agent #tag]` with a random tag that is new for every answer, so message text cannot pose as another turn. After following a stream, the task is read again so the history is complete.
- Finding an agent from one URL: a profile's `url` replaces `cardUrl`, `endpoint` and `mcpTools`, and the bridge finds the rest along a fallback chain: a static card fetched publicly (`url` itself if it ends in `.json`, else `<url>/.well-known/agent-card.json`, then `agent.json`, never the host root of a URL with a path), else A2A tools over MCP at `url`, found by their default names (exactly one set of `send-message`, `get-task`, `cancel-task` and `describe` with a shared prefix and suffix) with the card from the `describe` tool. The card's binding is then used: the new MCP tools binding extension, else its JSON-RPC interface. When nothing is found, the error lists what was tried, and the next call looks again.
- The MCP tools binding, an A2A extension (`tag:kelemen-marton.github.io,2026:a2a-bridge-for-mcp-clients/mcp-tools-binding/v1`, described in the README): an agent card names the MCP server (`mcpUrl`), A2A `version`, `tools` and `resultEnvelope` through which its agent is reached. It's also honoured in cards that `cardUrl` names. A card fetched over MCP may only confirm its own server; its interfaces and other MCP URLs are ignored.
- URLs in agent cards may contain `{site}`, and with the profile's `siteIdentity` `{cloudId}`, filled per site as in a profile's `endpoint`.
- The README describes serving A2A tools next to direct MCP tools on one server: the binding names the A2A set, plain MCP clients call the rest.
- `forget_agent_conversation` removes saved conversations from `list_agent_tasks`: one by `contextId`, or with `finished: true` every conversation whose last task has ended or that the agent no longer knows, optionally for one agent or site. Which conversations have ended is decided again under the file's lock, so one that another process just continued is kept. Only the bridge's record is removed; the agent keeps its tasks.

### Changed

- The docs present generic patterns for connecting agents (agents without a public card, per-site endpoints, polling, pre-registered OAuth clients, several sign-ins per agent); Atlassian Forge apps appear only as marked examples, and the Rovo preset stays the one built-in Atlassian feature. The package and MCP Registry descriptions say so too.
- Atlassian site checks are opt-in per profile with `"siteIdentity": "atlassian"`, which the Rovo preset sets: reading a sign-in's site, organization and account from the token, the `/me` and `tenant_info` lookups, `{cloudId}` in endpoints, bare site names such as `abc`, and refusing a sign-in for the wrong site. They no longer apply to every agent that signs in with Atlassian; profiles of such agents (Forge apps, for example) should add `"siteIdentity": "atlassian"` to keep them, and the bridge logs a hint when one is missing. A profile with `{cloudId}` or a bare site name and no `siteIdentity` is rejected.
- The Rovo stream-delta quirk comes only from the Rovo preset or the profile's `quirks`, no longer from the endpoint's host.
- The client registration endpoint a card extension names in `target_url` is described as a generic card hint.
- A card refresh no longer adopts an endpoint on another path of the same origin, or another transport: saved sign-ins are bound to the exact URL, so the current connection is kept (and the change logged), as for another origin.

### Security

- A profile `url` is treated as an MCP server only when the static card is certainly absent (a 4xx other than 408 or 429, or a body that is not a card). A timeout, network error, 5xx, 408 or 429 stops discovery with an error and the next call tries again, so a header secret is never sent to the card host because its card could not be read.
- Agent cards are checked field by field: values of the wrong type are dropped, so a malformed card cannot break later steps.
- The MCP tool scan for A2A tool sets ignores tool names that are not valid names before matching, so a server listing many long names cannot make it slow.
- Task history labels carry a random tag per answer, and invisible format characters and unusual line breaks are removed from agent output (see the history entry above).
- Data parts are indented only when small and shallow, and large JSON is shown on one line. Data nested more than 100 levels deep is replaced by a note: it used to overflow the stack while being shown, so the whole answer was lost.
- `list_agent_tasks` and `forget_agent_conversation` refuse a `site` that is not a hostname, instead of matching conversations without a site.
- With a site identity hook, saved sign-ins are read for their site only when they come from the hook's own authorization server. A site that cannot be checked because the token names none is logged and kept as a label, never recorded as confirmed.

## [0.2.6] - 2026-12-04

### Changed

- The README's addressing and payload-logging examples use a neutral example agent, `my-awesome-agent`.
- Releases publish to the MCP Registry with `mcp-publisher` v1.8.21.

## [0.2.5] - 2026-12-04

### Added

- A2A over MCP tools: `mcpTools` in a profile reaches an agent through a remote MCP server whose tools implement `SendMessage`, `GetTask`, `CancelTask` and `GetExtendedAgentCard` (for example a Forge app exposing A2A methods as `rovo:mcp` tools), instead of A2A JSON-RPC over HTTP. Tool names default to `<toolPrefix>send-message<toolSuffix>`, `get-task`, `cancel-task` and `describe`, and `tools` overrides any of them. Results are read from JSON text or `structuredContent`, a gateway's `{"content": "<JSON>"}` wrapping is unwrapped, and `{"error": {"code": "TASK_NOT_FOUND", …}}` maps to the matching A2A error. A `messageId` is sent when the send tool declares one, and kept if the message is re-sent after the server drops the MCP session. Polling only. Sign-in uses the existing MCP-style OAuth discovery and dynamic client registration.

## [0.2.4] - 2026-11-30

### Added

- `A2A_BRIDGE_LOG_PAYLOADS=1` logs every JSON-RPC request sent to an agent (method, endpoint, routing headers and params, including message text and metadata) to stderr, one line per request, capped at 64 KB. Credentials sent as headers are never logged and the endpoint's query string is hidden; profile `metadata` is logged as is, so it must not hold secrets. Off by default.
- `A2A_BRIDGE_SESSION_TITLES=0` stops saving the start of each conversation's first message as its title in `_sessions.json`; `list_agent_tasks` then shows the start time, and titles saved earlier are removed on the next write. On by default.

## [0.2.3] - 2026-11-30

### Added

- `siteMetadata` on agents and targets: raw `message.metadata` for one site at a time (for example an app agent's per-site ID), merged over `metadata` for the site that answers. Its sites must be among the agent's `sites`, and every merge must fit in 4 KB.
- `defaultTarget` on an agent: every message to that agent goes to the named target, including messages without an alias or `target` and follow-ups; `get_agent_task` and `cancel_agent_task` use it for tasks without saved routing. A different target named by alias or parameter is replaced, and the answer's note says so.

### Changed

- Saved conversations no longer keep message metadata: follow-ups rebuild it from the current profile for the site that answers, so one site's values never reach another.
- Profile files are rejected when a target routes to an agent that has a `defaultTarget`, or when two targets with the same name reach the same agent.

## [0.2.2] - 2026-11-30

### Added

- The project icon, "M2A" (MCP-to-A2A), in which the 2 is a bridge:
  - `assets/icon.svg` and `assets/icon.png` (512 px), also shown in the README;
  - in the MCP server info, inline as an SVG data URI, so clients that show server icons need not fetch anything;
  - in the MCP Registry entry, as HTTPS links to both files at the release tag.

### Changed

- The release workflow builds and publishes on Node 26.

## [0.2.1] - 2026-11-30

Release tooling only; the bridge itself is unchanged from 0.2.0.

### Changed

- Releases publish to npm only through trusted publishing (OIDC), with provenance; the one-time token used to bootstrap the first publish is gone.
- The release workflow waits until npm serves the new version before publishing to the MCP Registry, which validates the npm package (npm needs a short while to process a publish).

## [0.2.0] - 2026-11-30

First public release.

### Added

**MCP tools**

- `ask_agent` sends a message and waits for the answer; `get_agent_task` (optionally waiting until the task settles) and `cancel_agent_task` follow a task; `get_agent_skills` lists an agent's skills and input schemas; `list_agents` shows the agents with their skills, sites, sign-in state and account; `list_agent_tasks` lists the conversations this client started.
- Every answer carries its metadata in a separate block: agent, target, route, skill, site, organization, account, `contextId`, `taskId` and `trace`.

**Agents and the A2A protocol**

- Agent profiles (`agents.json`): each agent is reached through its card or an explicit endpoint (with `{site}`/`{cloudId}` templates for per-site endpoints such as Forge `apiRoute`), and authenticates with OAuth, a header secret, or nothing. Without a profile file, a built-in Atlassian Rovo preset is the only agent.
- A2A client for v0.3, v1.0 and the v1.1 release candidate over JSON-RPC: SSE streaming with re-attach (`SubscribeToTask`) and polling fallback, follow-ups through `contextId`/`taskId`, the v1.1 `timeline`, `generation`, `messageUpdate` and `StreamError`, and interface `tenant`s on every request.
- Agent cards: a public card, else the card next to the endpoint fetched with the agent's credentials, then the authenticated extended card (`GetExtendedAgentCard`); re-read in the background after `A2A_BRIDGE_CARD_TTL_MS`.
- Retries with exponential backoff and jitter (honouring `Retry-After`) for reads, cancels and metadata; message sends only on 429.
- W3C Trace Context: one `traceparent` trace per tool call, continued from the client's `_meta.traceparent` when given.
- An opt-in `streamDeltasWithoutAppend` quirk for agents (such as Rovo) that stream deltas with `append: false`, with a logged hint when another agent's stream looks like that.

**Addressing and skills**

- Targets behind an endpoint, addressed with `/name`/`@name` aliases or the `target` parameter, over the most standard route the agent advertises: another profile, a v1.x `tenant`, a declared extension, or a text instruction; profile and target `metadata` as a last-resort custom channel.
- Skills: `ask_agent` takes `skill` and `input`; structured input goes as a typed `data` part when the agent declares the proposed Media Type Schemas extension (a2aproject/A2A#2396) and speaks v1.x, otherwise as text.

**Sites, accounts and sign-in**

- Sites: several sign-ins per agent (`login --site <host>`, custom domains included; a renamed site keeps its sign-in). Calls find the site from the `site` parameter, the conversation, the only site or the message, or ask the user (MCP elicitation). For Atlassian, the site and account come from the token, the site is checked against its public `tenant_info`, and the account name comes from `/me` once per sign-in.
- OAuth: RFC 9728/8414 discovery, RFC 7591 dynamic client registration or a pre-registered client, PKCE (S256), refresh with rotation under a cross-process lock, credentials per agent and site bound to their issuer, token endpoint and endpoint.
- Configurable callback (`auth.redirectUri`): loopback on `127.0.0.1`, `localhost` (IPv4 and IPv6) or `[::1]`, or an https callback in paste mode.

**Conversations**

- Saved conversations (`_sessions.json`): follow-ups, polls and cancels find their agent, site and routing after restarts; a reply to a waiting task goes to it (after the agent confirms it still waits); a message naming an ended task starts a new one in the same conversation; tasks the agent no longer knows are marked lost.

**CLI and distribution**

- CLI commands `serve` (default), `agents`, `login [agent] [--site <host>]`, `logout [agent] [--site <host>]`, `help` and `--version`, as `a2a-bridge-for-mcp-clients` and `a2a-bridge`.
- `server.json` for the official MCP Registry, and a tag-driven release workflow (npm trusted publishing with provenance, MCP Registry, GitHub release).
- CI on Linux (Node 22, 24, 26), Windows and macOS, with an integration test against the official A2A SDK and an end-to-end OAuth test against a mock authorization server.

### Security

- **Transport:** HTTPS only (loopback excepted), and URLs learned from HTTPS sources cannot downgrade to cleartext loopback. Credential-bearing requests never follow redirects, and response and stream sizes are bounded.
- **Credentials:** tokens go only to the endpoint's origin, and a tenant interface elsewhere is skipped. Profile secrets come only from `A2A_BRIDGE_SECRET_*` variables and are never written to disk; a client secret needs configured authorization and token endpoints. Authorization-server metadata must state its issuer. A changed endpoint or authorization server never overwrites or replaces a saved sign-in; that needs `login`.
- **Untrusted output:** agent answers are wrapped as untrusted content. Metadata values are single lines, agent error messages are cut to one line and error results to 2,000 characters, and remote text is stripped of control characters before logging.
- **Sites:** lookups follow no redirects, quote no responses, and refuse IP literals and local names. A site name from a tool call that isn't registered is only looked up on `*.atlassian.net`. Token claims are read only for Atlassian sign-ins.
- **Saved conversations:** schema-checked and size-capped, keyed by site, never storing interface URLs, keeping only valid ids, and listed per MCP client. `list_agent_tasks` never starts a sign-in.
- **Sign-in:** a taken IPv6 port fails a `localhost` callback, and a paste-mode timeout closes the prompt. Lock files carry an owner token, and stale locks are broken by one process at a time.
- **Releases:** tests run in a job without publishing permissions.

[0.2.1]: https://github.com/kelemen-marton/a2a-bridge-for-mcp-clients/releases/tag/v0.2.1
[0.2.0]: https://github.com/kelemen-marton/a2a-bridge-for-mcp-clients/releases/tag/v0.2.0
