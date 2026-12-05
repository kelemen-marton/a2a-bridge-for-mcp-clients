# Design note: a site-aware MCP router

Status: proposed. Nothing here is implemented yet. It builds on [plain MCP mode](plain-mcp-mode.md).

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

Fanning out runs a tool once per site. That's what you want for a query, not for an action that writes to production three times.

- A tool can fan out when its definition on the sites has `readOnlyHint: true`.
- The profile decides in the end, with `fanOut`:
  - `"fanOut": false` turns it off for the agent;
  - `"fanOut": { "include": [...] }` or `{ "exclude": [...] }` lists upstream tool names. `include` can allow a tool without `readOnlyHint`, because it is the user's own choice. Setting both is an error.
- Annotations come from the server, so by themselves they are hints. A user who doesn't trust a server's hints sets `fanOut` explicitly.

### The argument

Tools that can fan out take a second argument, `bridge_sites`. Other tools don't, so the model can't be confused into fanning out a write.

- `bridge_sites` is an array (at least one item) of:
  - site labels or aliases;
  - `tag:<tag>`: every active site with that tag that offers the tool;
  - `all`: every active site that offers the tool.
- `bridge_site` and `bridge_sites` can't both be set. A `bridge_sites` with one site is a plain call.
- The selection is expanded to labels and checked against the sites that offer the tool before anything is sent. A selector that matches no site is an error naming the sites that exist.
- "Search the production sites" becomes `"bridge_sites": ["tag:prod"]`, which runs on prod-us and prod-eu but not on stage.

### Running and combining

- The calls run in parallel, at most 4 at a time, each with the usual timeout and limits.
- A site without a saved sign-in is not signed in during a fan-out: that could open several browser windows at once. Its section says to call `<prefix>__connect` for it, and the other sites still run.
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

A client environment (a Claude Code project, a desktop profile) should load only the agents and sites it needs. Inactive ones register no tools, list nothing at startup and are left out of `list_agents`, so they take no context at all.

### How it is set

The environment variable `A2A_BRIDGE_ACTIVATE`, set where the client registers the bridge, for example in a project's `.mcp.json`:

```json
{
  "mcpServers": {
    "a2a": {
      "command": "npx",
      "args": ["-y", "a2a-bridge-for-mcp-clients"],
      "env": { "A2A_BRIDGE_ACTIVATE": "tag:observability, rovo" }
    }
  }
}
```

- The value is a comma-separated list of selectors:
  - `<agent>`: the agent with all its sites;
  - `<agent>:<site>`: one site of an agent;
  - `tag:<tag>`: every agent or site with that tag;
  - `!<selector>`: excludes what the selector matches, after the inclusions.
- Unset or empty means everything is active, as today.
- `tag:prod, !mon:stage` and `mon:prod-us, mon:prod-eu` both activate only the production sites of `mon`.
- Selectors that match nothing are logged at startup, so a typo is visible.
- An agent with no active site is inactive. If the default agent is inactive, the first active A2A agent becomes the default for that run.

### Why an environment variable, not a project file

A file such as `.a2a-bridge.json` in the project would also work, and could be read from the client's working folder. But anyone who can commit to a repository could write it. An environment variable sits in the client's own registration of the bridge, next to the command it runs.

Activation can only narrow the user's profiles: it never adds an agent, a URL or a credential. So a project file would be safe in principle, and can be added later as an opt-in. The first version reads only `A2A_BRIDGE_ACTIVATE`.

## Trust and limits

- Labels, aliases and tags come from the user's profile, never from a server or the model. The model chooses among them; it can't add to them.
- Every existing invariant holds: HTTPS only, no redirects on POST, bounded responses, tokens bound per site, nothing logs a token, results delimited as untrusted.
- Fan-out is bounded: at most 4 calls at a time, and at most 10 sites per call.
- No silent fallback from one site to another.

## Testing

- Unit tests:
  - the named-site schema: labels, URLs, alias and tag rules, alias collisions, the error for `siteIdentity` with named sites, per-site `auth`;
  - alias resolution, and `defaultSite` with and without activation;
  - `bridge_site` descriptions with facets;
  - fan-out eligibility: `readOnlyHint`, `fanOut` include, exclude and `false`;
  - `bridge_sites` expansion for labels, aliases, `tag:` and `all`; the errors for an unknown selector and for both arguments set;
  - combined results: sections, errors per site, `isError` only when all fail, the size share, a site without a sign-in;
  - `A2A_BRIDGE_ACTIVATE` parsing and matching: agent, `agent:site`, `tag:`, `!`, unknown selectors; an inactive default agent.
- Integration test: three fixture MCP servers as stage, prod-us and prod-eu of one agent, through a real MCP client:
  - a single-site call by label and by alias;
  - a fan-out with `tag:prod`;
  - one site failing during a fan-out;
  - activation that hides stage, so its tools and sign-in never load.

## Alternatives considered

- **A separate router tool, outside the bridge.** Rejected for now: it would duplicate sign-in, token binding and the MCP client code, and users would again register two servers. The code can be split out later if it grows apart from A2A.
- **One agent per instance**, as today. Rejected: the model sees every tool once per instance, and fan-out is impossible.
- **Tool names per site** (`<prefix>__<site>__<tool>`). Rejected, as in plain mode: names get too long and the tool list grows with every site.
- **Routing in the bridge from keywords.** Rejected: the bridge doesn't see the prompt. The model routes; the bridge describes and checks.
- **One argument for one or several sites.** Rejected: it would let the model fan out any tool, writes included, and some clients handle a string-or-array schema poorly.
- **Retrying a failed call on another site.** Rejected: sites can differ in data residency and environment.

## Settings

- `sites`: a list of hostnames (today), or an object of named sites `{ url?, description?, aliases?, tags?, auth? }`.
- `tags`: agent-level tags.
- `defaultSite`: the site for calls that name none.
- `fanOut`: `false`, or `{ include? | exclude? }`. Only with `"mcpMode": "plain"`.
- `A2A_BRIDGE_ACTIVATE`: selectors for the agents and sites active in this environment.
