# atlassian-rovo-a2a-bridge

A local stdio [MCP](https://modelcontextprotocol.io) server that exposes
[Atlassian Rovo's A2A gateway](https://a2a.atlassian.com/.well-known/agent.json)
as MCP tools. It works with any MCP client that can launch a local stdio server:
Claude Code, Claude Desktop, Codex, Cursor, VS Code, Windsurf and others.

Runtime dependencies: `@modelcontextprotocol/sdk` and `zod`. Everything else
(the A2A JSON-RPC/SSE client and OAuth with DCR, PKCE and refresh) uses Node built-ins.

## Setup

```bash
npm install && npm run build
node dist/index.js login      # sign in once through the browser
```

An Atlassian org admin has to enable A2A first, under **Atlassian Administration → Agent2Agent connections**.
The agent card is public, but task execution stays off until an admin enables it. Without that, calls fail with 403.

Sign in before you register the server with a client. Otherwise the first tool call has to wait for the browser sign-in, which can take longer than some clients' tool-call timeouts.
The consent screen picks the Atlassian site Rovo works against. To switch sites, run `logout`, revoke the app at
<https://id.atlassian.com/manage-profile/apps>, then run `login` again.

### Registering with a client

Every client needs the same thing: run `node /absolute/path/to/dist/index.js` over stdio.
GUI apps often don't inherit your shell's `PATH` (nvm, for example), so give the full path to `node` when it isn't found.

**Claude Code**

```bash
claude mcp add rovo-a2a -- node /absolute/path/to/dist/index.js
```

**Claude Desktop**: `~/Library/Application Support/Claude/claude_desktop_config.json`.
**Cursor**: `~/.cursor/mcp.json`. **Windsurf**: `~/.codeium/windsurf/mcp_config.json`.

```json
{
  "mcpServers": {
    "rovo-a2a": { "command": "node", "args": ["/absolute/path/to/dist/index.js"] }
  }
}
```

**VS Code**: `.vscode/mcp.json` or the user-level `mcp.json`.

```json
{
  "servers": {
    "rovo-a2a": { "type": "stdio", "command": "node", "args": ["/absolute/path/to/dist/index.js"] }
  }
}
```

**Codex**: `~/.codex/config.toml`. A Rovo answer usually takes 20–30 s, so raise the tool timeout.

```toml
[mcp_servers.rovo-a2a]
command = "node"
args = ["/absolute/path/to/dist/index.js"]
tool_timeout_sec = 300
```

## Tools

| Tool | Purpose |
| --- | --- |
| `ask_rovo(message, contextId?, taskId?)` | Sends a message and waits until the task finishes, needs input, or `ROVO_A2A_ASK_TIMEOUT_MS` elapses. Returns the answer plus `contextId`/`taskId`. |
| `get_rovo_task(taskId)` | Checks a task that was still running. |
| `cancel_rovo_task(taskId)` | Cancels a running task. |

To keep a conversation going, pass `contextId`. To answer a task in the `input-required` state, pass both `contextId` and `taskId`.

## How it works

1. Fetches the agent card. The JSON-RPC endpoint and protocol version (v0.3 or v1.0) come from the card.
2. Discovers OAuth: RFC 9728 protected-resource metadata, then RFC 8414 server metadata. If discovery fails, it uses the card's `securitySchemes` and DCR extension instead.
3. Registers a public client via Dynamic Client Registration. Sign-in is authorization code + PKCE (S256) with a loopback redirect to `http://127.0.0.1:33418/callback`.
4. Uses `message/stream` (SSE) when the card advertises streaming, which Rovo does. Rovo rejects a second *asynchronous* task in the same context, and its CDN cuts off `message/send` after about 30 s. Streaming avoids both problems. If the stream drops before the task settles, the bridge follows the task with `tasks/get`. Without streaming, it sends a non-blocking `message/send` and polls.
   Rovo streams word deltas marked `append: false` while the artifact is still open (`lastChunk: false`). The bridge joins those deltas, but still treats cumulative snapshots as replacements.
5. Saves the client and tokens to `~/.config/atlassian-rovo-a2a-bridge/auth.json` (mode 0600) and refreshes them automatically. After a 401 it refreshes the token and retries once.

The bridge logs only to stderr; stdout carries the MCP protocol.

## Security

`ask_rovo` can create, edit and delete Jira and Confluence content with your permissions, and its answers can quote text written by other people. Don't auto-approve it. Read [SECURITY.md](SECURITY.md) for the threat model, how credentials are protected, and how to report vulnerabilities.

## Configuration (env)

| Variable | Default |
| --- | --- |
| `ROVO_A2A_CARD_URL` | `https://a2a.atlassian.com/.well-known/agent.json` |
| `ROVO_A2A_CALLBACK_PORT` | `33418` (changing it re-registers the client) |
| `ROVO_A2A_ASK_TIMEOUT_MS` | `180000` |
| `ROVO_A2A_REQUEST_TIMEOUT_MS` | `120000` |
| `ROVO_A2A_LOGIN_TIMEOUT_MS` | `300000` |
| `ROVO_A2A_SCOPES` | from the card (`read:me offline_access full_access:chat:rovo`) |
| `ROVO_A2A_AUTH_FILE` | `$XDG_CONFIG_HOME/atlassian-rovo-a2a-bridge/auth.json` |

`node dist/index.js logout` deletes the stored credentials.

## Development

```bash
npm test   # tsc --noEmit + node:test (runs the .ts sources directly; needs Node >= 22.18)
```

GitHub Actions (`.github/workflows/ci.yml`) runs the typecheck, the unit tests, the build and an MCP stdio smoke test on Node 22, 24 and 26. It runs on every push to `main` and on every pull request. Renovate (`renovate.json`) keeps dependencies and pinned actions up to date and raises vulnerability fixes immediately.
