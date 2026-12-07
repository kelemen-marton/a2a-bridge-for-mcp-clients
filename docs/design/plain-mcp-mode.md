# Design note: plain MCP mode for agents behind an MCP server

Status: implemented in 0.4.0.

## Three ways to reach an agent

| Use case | How the bridge reaches the agent | What the MCP client sees |
| --- | --- | --- |
| **Native A2A** (the bridge's purpose) | A2A over JSON-RPC | The bridge's A2A tools: `ask_agent`, `get_agent_task`, ... The agent has no tools of its own: its card lists skills, which are invoked by sending a message. |
| **A2A over MCP** | The agent's A2A tools (`send-message`, `get-task`, ...) on its MCP server | The same A2A tools as for a native agent. |
| **Plain MCP** | The agent's own tools on its MCP server | Today: nothing. The MCP client has to connect to the agent's MCP server itself, without the bridge. |

For a native agent there is nothing to choose: the profile decides how it is reached. For an agent behind an MCP server there are two options, A2A over MCP or plain MCP. To compare them today, you connect both the bridge and the agent's MCP server, and enable only one at a time. Otherwise the model sees two tool sets for the same agent and picks between them, and a separate test client is needed to call the plain tools.

## Proposal

Add one setting for agents behind an MCP server:

```json
{
  "agents": {
    "report-writer": {
      "url": "https://mcp.example.com/report-writer",
      "mcpMode": "plain"
    }
  }
}
```

- `"mcpMode": "a2a"` (default): today's behaviour. The agent is reached through the A2A tools, over its A2A tools on the MCP server.
- `"mcpMode": "plain"`: the bridge acts as an MCP proxy for this agent. It exposes the server's own tools under prefixed names, and the agent no longer appears in the A2A tools.

It is one setting with two values, not two flags, so "both" and "neither" can't be configured. Switching means editing the profile and restarting the MCP client.

`mcpMode` applies to a profile with `mcpTools`, or a `url` or `cardUrl` whose card names the MCP tools binding. On a profile that reaches the agent over JSON-RPC (an `endpoint`, or a card without the binding), `mcpMode` is an error.

### Why a profile setting, not a model choice

The mode decides which server gets the user's credentials and which tools a model can call. A model choosing it from its prompt would be unreliable, and agent output in the conversation could steer it. A profile setting is explicit, reviewable and testable.

## Behaviour in plain MCP mode

### Tool names

- Each forwarded tool is named `<agent>__<tool>`, for example `report-writer__start-report`. Agent names already match `[a-z0-9][a-z0-9_-]{0,63}`, so the double underscore keeps names unambiguous.
- Names must fit the strictest common client limit, `^[A-Za-z0-9_-]{1,64}$`. A tool whose prefixed name is longer, or contains other characters, is skipped and logged once. A profile can set a shorter prefix in `forwardedTools.prefix` to make room.
- The agent's A2A tools (the binding's `send-message`, `get-task`, `cancel-task`, `describe`) are hidden. They belong to A2A mode.

### Which tools are forwarded

- By default, every tool the server lists except the A2A set, up to 256 tools per agent. Over the cap, the rest are skipped and logged, and the user is asked whether to forward them all; an approved limit (at most 1,024) is kept per agent, and `forwardedTools.max` sets it in the profile.
- The profile's `forwardedTools` object holds the plain mode settings:

  ```json
  "mcpMode": "plain",
  "forwardedTools": {
    "include": ["start-report", "get-report"],
    "prefix": "rw"
  }
  ```

  `include` keeps only the named tools, `exclude` drops the named ones (exact names; setting both is an error), and `prefix` replaces the agent name in forwarded tool names (`rw__start-report`).
- `forwardedTools` is used only with `"mcpMode": "plain"`. A profile that sets it with any other mode is refused at startup, so the setting is never silently ignored. It is unrelated to `mcpTools.tools`, which names the agent's A2A tools on its server.

### Why A2A mode has no tool filter

In A2A mode, native or over MCP, the client never sees the agent's tools. It sees the bridge's fixed tools, and the agent does whatever a message asks within its own permissions.

- A native agent's skills only describe what it can do. A message is free text and can ask for anything, so hiding skills would not stop the agent from doing that work. It would look like a control without being one. The real limit is the agent's permissions and OAuth scopes.
- An A2A-over-MCP agent's A2A tools are the fixed set the protocol needs. Filtering them would break A2A, not restrict the agent.
- In plain MCP mode each tool is a separate action, and the bridge refuses calls to tools it doesn't forward. There the filter is a real limit.

### Sites

Plain MCP mode supports several sites, as native A2A does.

- Each site is listed separately, with its own sign-in and, where the MCP URL contains `{site}` or `{cloudId}`, its own server.
- The bridge gives the MCP client one tool list, so each tool appears once. With several sites, every forwarded tool gets an extra argument, `bridge_site`, whose allowed values are only the sites that advertise that tool. A call for a site that doesn't have the tool is rejected by the schema, before anything is sent upstream.
- The argument is named `bridge_site`, never `site`, so it can't collide with an upstream tool's own arguments. If an upstream tool already has a `bridge_site` argument, the tool is skipped and logged. The bridge removes the argument before forwarding the call.
- If `bridge_site` is missing, the user is asked, as `ask_agent` does today.
- When the same tool name has different definitions on different sites, one tool can carry only one schema. The sites that share the definition of the first site in profile order get the tool. The others are left out for that tool, and this is logged.
- With one site, no `bridge_site` argument is added.

### When the tool list is read

Listing tools needs credentials, and the bridge must never open a browser sign-in at startup.

- For each site with a saved sign-in, the bridge lists the tools in the background at startup and registers them. It then sends `notifications/tools/list_changed`. The SDK's `McpServer.registerTool` returns handles that can be updated and removed later, so this fits the current server code.
- While any configured site has no saved sign-in, the bridge also registers `<agent>__connect`, which takes `bridge_site` when the agent has several sites. Calling it runs the usual sign-in for that site, lists its tools and updates the tool list. It is removed once every site is signed in.
- The last tool list per site is cached in the credentials directory, with names, descriptions and schemas only, no secrets. Clients that ignore `list_changed` then still see the tools on their next start.

### Calls

- `tools/call` is forwarded with the arguments as given, minus `bridge_site`. The upstream server validates them.
- The same client code is reused: one MCP session per agent and site, no redirects, bounded responses, a 401 renews the token once, and retries only when the request was not processed (429, or a lost session).
- `isError` is passed through. Cancellation from the client (`notifications/cancelled`) is forwarded. Progress notifications, sampling and elicitation from the upstream server are not supported. Resources and prompts are not forwarded.

### Results: text only

Workflow agents exchange text: context, commands and answers. Atlassian's offerings are text too: Rovo's A2A card declares only `text/plain` input and output for its skills, and Forge `rovo:mcp` tools return an action's value, which the gateway passes on as text.

- Text content and `structuredContent` are forwarded inside the same untrusted-content delimiters as agent answers.
- All other content (images, audio, embedded resources, resource links) is dropped, with a note in the result naming what was left out, for example `[1 image left out: the bridge forwards text only]`.
- This can be reconsidered when a use case needs it. Images would then need a size limit and a label naming the agent, and resource links would raise the question of who fetches them.

## Trust boundary

Tool definitions from the server are untrusted, like agent output, and they reach the model as tool descriptions. That makes them a prompt-injection surface that A2A mode doesn't have.

- Descriptions are cut to a bounded length (proposed: 2,000 characters), stripped of invisible format characters as agent text already is, and prefixed with the agent's name and a note that they come from that agent.
- Input schemas are size-limited. Over the limit, the tool is skipped and logged.
- `_meta` is not forwarded. Annotations such as `readOnlyHint` and `destructiveHint` are forwarded as hints for the client, but the bridge never relies on them.
- Every existing invariant holds: stdout stays the MCP channel, credentials go only to the profile's MCP URL over HTTPS, tokens stay bound to that URL and its authorization server, and nothing logs a token.

## Recommendation for users (README)

The bridge can't stop anyone from also connecting the agent's MCP server to the same client, so there is no fool-proof way to keep the two tool sets apart. The README should recommend:

- Connect only the bridge in a given environment, and choose each agent's mode in its profile.
- To compare the modes, switch `mcpMode` and restart, rather than connecting the agent's MCP server next to the bridge.
- If both are connected anyway, the model sees the same agent twice: as tools from the server, and as A2A or plain tools from the bridge.

This is separate from the README section on agents that offer A2A tools next to plain tools on their own MCP server. That section is advice for agent authors and stays as it is.

## Testing

- Unit tests: name prefixing and the 64-character limit, include and exclude filters, the 100-tool cap, hiding of the A2A set, `bridge_site` values per tool, the first-site rule for differing definitions, description cutting, schema size limits, dropping non-text content with a note, the error for `mcpMode` on a JSON-RPC agent, and the error for `forwardedTools` without `"mcpMode": "plain"`.
- Integration test: the existing MCP tools fixture agent, connected once with `"mcpMode": "a2a"` and once with `"mcpMode": "plain"`, through the same bridge and a real MCP client. A second fixture site with a different tool list covers `bridge_site`. This replaces the separate plain MCP test client.

## Alternatives considered

- **Choosing the mode in the prompt.** Rejected for the reasons above.
- **A "both" mode, or two flags.** Rejected: they bring back the duplicate tool sets this change is meant to remove.
- **A separate proxy binary.** Rejected: it would duplicate sign-in, token binding and the transport code, and users would again connect two servers.
- **One tool set per site** (`<agent>__<site>__<tool>`). Rejected: names would often exceed 64 characters, and the tool list would grow with every site.
- **The union of all sites' tools, failing at call time.** Rejected: the schema can say in advance which sites have a tool.

## Settings

- `mcpMode`: `"a2a"` (default) or `"plain"`. Only for agents behind an MCP server.
- `forwardedTools`: `{ include?, exclude?, prefix? }`. Only with `"mcpMode": "plain"`.

No open questions remain.
