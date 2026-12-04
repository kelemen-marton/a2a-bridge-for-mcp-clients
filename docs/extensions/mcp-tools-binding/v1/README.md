# A2A extension: MCP tools binding, v1

**URI:** `https://github.com/kelemen-marton/a2a-bridge-for-mcp-clients/tree/main/docs/extensions/mcp-tools-binding/v1`

An agent card declares this extension when its agent can be reached through a
remote [MCP](https://modelcontextprotocol.io/) server whose tools implement the
A2A methods, for example a Forge app that exposes A2A methods as `rovo:mcp`
tools. It tells a client which MCP server to call and which tool carries which
A2A method. Clients that don't know the extension ignore it and use the card's
other interfaces, if it has any.

It's a data-only extension: it adds nothing to messages, and agents don't need
to look for it in requests.

## Declaring it

Add it to `capabilities.extensions` with `required: false`:

```json
{
  "name": "Work item agent",
  "capabilities": {
    "extensions": [
      {
        "uri": "https://github.com/kelemen-marton/a2a-bridge-for-mcp-clients/tree/main/docs/extensions/mcp-tools-binding/v1",
        "description": "A2A methods as tools of an MCP server",
        "required": false,
        "params": {
          "mcpUrl": "https://mcp.example.com/apps/work-item-agent",
          "version": "1.0",
          "tools": {
            "SendMessage": "work-item-agent-send-message",
            "GetTask": "work-item-agent-get-task",
            "CancelTask": "work-item-agent-cancel-task",
            "GetExtendedAgentCard": "work-item-agent-describe"
          },
          "resultEnvelope": "content-json"
        }
      }
    ]
  }
}
```

## Params

| Param | Required | Meaning |
| --- | --- | --- |
| `mcpUrl` | yes | The MCP server (Streamable HTTP). It must be `https` (plain `http` only on loopback hosts, for local testing). It may contain `{site}` (an Atlassian site's hostname) and `{cloudId}` (that site's cloud id), which a client fills in for the site it talks to. |
| `version` | no | The A2A version of the objects the tools take and return: `"1.0"` (default) or `"1.1"`. |
| `tools` | no | The tool for each A2A method: `SendMessage`, `GetTask`, `CancelTask` and `GetExtendedAgentCard`, all four, each a valid MCP tool name (1–128 letters, digits, `_`, `-` and `.`). Without it, a client lists the server's tools and uses the one set named `<prefix>send-message<suffix>`, `<prefix>get-task<suffix>`, `<prefix>cancel-task<suffix>` and `<prefix>describe<suffix>` for a shared prefix and suffix; if it finds no such set, or more than one, there is no binding. |
| `resultEnvelope` | no | `"content-json"`: each tool's text result is `{"content": "<the A2A object as a JSON string>"}` (as a gateway may wrap it). Clients unwrap it. Without it, the text result is the A2A object as JSON (or the tool returns `structuredContent`). |

Clients ignore params they don't know, so later minor versions can add optional
ones. A client that can't use the params (a missing or insecure `mcpUrl`, an
invalid tool name, an unknown `resultEnvelope`) ignores the extension.

## The tools

| A2A method | Arguments | Result |
| --- | --- | --- |
| `SendMessage` | `message` (text), optional `contextId`, `taskId` (to answer a task that needs input); `messageId` and `metadata` if the tool's input schema declares them | `{ "task": <Task> }` or `{ "message": <Message> }` |
| `GetTask` | `taskId` | the Task |
| `CancelTask` | `taskId` | the Task |
| `GetExtendedAgentCard` | none | the AgentCard |

A2A errors come back as a result, not as an MCP error:
`{ "error": { "code": "TASK_NOT_FOUND", "message": "…" } }`, where `code` is an
A2A error name (`TASK_NOT_FOUND`, `TASK_NOT_CANCELABLE`, `UNSUPPORTED_OPERATION`,
…) or a JSON-RPC error code. A tool call is one request and one response, so
there is no streaming: the send tool returns the task at once and the agent
works in the background, and clients poll with `GetTask`.

## Where the card comes from

- **A static card**, served publicly: `<url>/.well-known/agent-card.json` for
  the agent's URL, or any `.json` URL. It may name an MCP server on any `https`
  origin.
- **The card tool** of the MCP server itself (`GetExtendedAgentCard`), fetched
  with the user's credentials.

## Security

- A client sends credentials only to `mcpUrl`. Sign-in is discovered there (MCP
  authorization: the server's protected-resource metadata, RFC 9728) and stays
  bound to that URL; a card that later names another server needs a new sign-in.
- A public `https` card can't name a cleartext `mcpUrl`.
- A card fetched over MCP (from the card tool) can only confirm the server it
  came from: if it names another `mcpUrl`, or lists other interfaces, clients
  ignore them, so a server can't move a client's credentials elsewhere.
- Tool results are agent output: clients treat them as untrusted data.

## Implementations

- [A2A Bridge for MCP Clients](https://github.com/kelemen-marton/a2a-bridge-for-mcp-clients)
  (client): reads the extension from a static card, and checks it in a card
  fetched over MCP.
