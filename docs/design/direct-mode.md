# Design note: direct mode for agents reached over MCP

Status: proposed. Nothing here is implemented yet.

## The three ways to reach an agent

An agent can be reached in three ways, and the bridge covers two of them today:

| Use case | What the MCP client sees | Who speaks what |
| --- | --- | --- |
| **A2A** (the bridge's purpose) | The bridge's A2A tools: `ask_agent`, `get_agent_task`, ... | The bridge speaks A2A over JSON-RPC to the agent. |
| **A2A over MCP** | The same A2A tools | The bridge calls the agent's A2A tools (`send-message`, `get-task`, ...) on its MCP server. |
| **Direct MCP** | The agent's own tools, shaped for the job | Today: the MCP client connects to the agent's MCP server itself, without the bridge. |

To compare the last two, you currently connect both the bridge and the agent's MCP server, and enable only one at a time. Otherwise the model sees two tool sets for the same agent and picks between them. A standalone test client was needed to call the direct tools.

## Proposal

Add a per-agent setting that chooses which tool set the bridge exposes for that agent:

```json
{
  "agents": {
    "report-writer": {
      "url": "https://mcp.example.com/report-writer",
      "expose": "direct"
    }
  }
}
```

- `"expose": "a2a"` (default): today's behaviour. The agent is reached through the A2A tools.
- `"expose": "direct"`: the bridge acts as an MCP proxy for this agent. It exposes the server's own tools under prefixed names, and the agent no longer appears in the A2A tools.

The choice is exclusive per agent: there is no "both". Switching means editing the profile and restarting the MCP client (or reloading the bridge, if the client supports it).

Direct mode needs an MCP server: a profile with `mcpTools`, or a `url` or `cardUrl` whose card names the MCP tools binding. A profile that reaches only a JSON-RPC interface (an `endpoint`, or a card without the binding) is refused with a clear error.

### Why a profile setting, not a model choice

The mode decides which server gets the user's credentials and which tools a model can call. A model choosing it from its prompt would be unreliable, and agent output in the conversation could steer it. A profile setting is explicit, reviewable and testable.

## Behaviour in direct mode

### Tool names

- Each forwarded tool is named `<agent>__<tool>`, for example `report-writer__start-report`. Agent names already match `[a-z0-9][a-z0-9_-]{0,63}`, so the double underscore keeps names unambiguous.
- Names must fit the strictest common client limit, `^[A-Za-z0-9_-]{1,64}$`. A tool whose prefixed name is longer, or contains other characters, is skipped and logged once. A profile can set a shorter `directPrefix` to make room.
- The agent's A2A tools (the binding's `send-message`, `get-task`, `cancel-task`, `describe`) are hidden. They belong to A2A mode.

### Which tools are forwarded

- By default, every tool the server lists except the A2A set, up to a cap (proposed: 100 tools per agent).
- `directTools: { "include": [...], "exclude": [...] }` filters by exact tool name. `include` wins when both are set.

### When the tool list is read

Listing tools needs credentials, and the bridge must never open a browser sign-in at startup.

- With a saved sign-in, the bridge lists the tools in the background at startup and registers them. It then sends `notifications/tools/list_changed`. The SDK's `McpServer.registerTool` returns handles that can be enabled and removed later, so this fits the current server code.
- Without a saved sign-in, the bridge registers one tool, `<agent>__connect`. Calling it runs the usual sign-in, lists the tools, registers them and removes itself.
- The last tool list is cached in the credentials directory, with names, descriptions and schemas only, no secrets. Clients that ignore `list_changed` then still see the tools on their next start.

### Calls

- `tools/call` is forwarded with the arguments as given. The upstream server validates them.
- The same client code is reused: one MCP session per agent, no redirects, bounded responses, a 401 renews the token once, and retries only when the request was not processed (429, or a lost session).
- Results: `isError` is passed through. Text content and `structuredContent` are forwarded inside the same untrusted-content delimiters as agent answers. Images, audio and embedded resources are dropped in the first version, with a note in the result saying so.
- Cancellation from the client (`notifications/cancelled`) is forwarded. Progress notifications, sampling and elicitation from the upstream server are not supported in the first version. Resources and prompts are not forwarded.

### Sites

The forwarded tool schemas come from the server, so the bridge can't add a `site` argument without changing them. In the first version, direct mode requires an agent with at most one site. Agents with several sites stay in A2A mode, or use one profile per site.

## Trust boundary

Tool definitions from the server are untrusted, like agent output, and they reach the model as tool descriptions. That makes them a prompt-injection surface that A2A mode doesn't have.

- Descriptions are cut to a bounded length (proposed: 2,000 characters), stripped of invisible format characters as agent text already is, and prefixed with the agent's name and a note that they come from that agent.
- Input schemas are size-limited. Over the limit, the tool is skipped and logged.
- `_meta` is not forwarded. Annotations such as `readOnlyHint` and `destructiveHint` are forwarded as hints for the client, but the bridge never relies on them.
- Every existing invariant holds: stdout stays the MCP channel, credentials go only to the profile's MCP URL over HTTPS, tokens stay bound to that URL and its authorization server, and nothing logs a token.

## Recommendation for users (README)

The bridge can't stop anyone from also connecting the agent's MCP server to the same client, so there is no fool-proof way to keep the two tool sets apart. The README should recommend:

- Connect only the bridge in a given environment, and choose each agent's mode in its profile.
- To compare the modes, switch `expose` and restart, rather than connecting the agent's MCP server next to the bridge.
- If both are connected anyway, the model sees the same agent twice, as direct tools from the server and as A2A or direct tools from the bridge.

This is separate from the README section on agents that offer A2A tools next to direct tools on their own MCP server. That section is advice for agent authors and stays as it is.

## Testing

- Unit tests: name prefixing and the 64-character limit, include and exclude filters, hiding of the A2A set, description cutting, schema size limits, refusal for JSON-RPC agents and multi-site agents.
- Integration test: the existing MCP tools fixture agent, connected once with `"expose": "a2a"` and once with `"expose": "direct"`, through the same bridge and a real MCP client. This replaces the standalone direct-mode test client.

## Alternatives considered

- **Choosing the mode in the prompt.** Rejected for the reasons above.
- **A "both" mode.** Rejected: it brings back the duplicate tool sets this change is meant to remove.
- **A separate proxy binary.** Rejected: it would duplicate sign-in, token binding and the transport code, and users would again connect two servers.

## Open questions

1. Setting names: `expose` and `directTools`, or something clearer?
2. Should the cap be 100 tools per agent, or lower, given how many tools models handle well?
3. Should a `site` be selectable for direct mode later, for example as one tool set per configured site?
4. Should images and resources be forwarded in a later version, and with which size limits?
