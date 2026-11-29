# A2A Bridge for MCP Clients

`a2a-bridge-for-mcp-clients` is a local stdio [MCP](https://modelcontextprotocol.io) server that lets MCP clients (Claude Code, Claude Desktop,
Codex, Cursor, VS Code, Windsurf and others) talk to [A2A](https://a2a-protocol.org) agents through one tool.
[Atlassian Rovo](https://a2a.atlassian.com/.well-known/agent.json) works out of the box. You can add any other A2A agent in a
profile file.

Runtime dependencies: `@modelcontextprotocol/sdk` and `zod`. Everything else is hand-written on Node built-ins:
- the A2A client: v0.3 and v1.0, JSON-RPC, SSE streaming;
- OAuth: RFC 9728/8414 discovery, dynamic client registration, PKCE, refresh.

## Setup

Requires Node.js 22 or later. Sign in once (this opens your browser):

```bash
npx -y a2a-bridge-for-mcp-clients login
```

Without a profile file the only agent is Rovo. Before it works, an Atlassian org admin must enable A2A under **Atlassian Administration → Agent2Agent connections**. Without that, calls fail with 403.

Sign in before you register the server with a client. Otherwise the first tool call waits for the browser sign-in, which can take longer than some clients' tool-call timeouts.

### Registering with a client

Every client needs the same thing: run `npx -y a2a-bridge-for-mcp-clients` over stdio.
GUI apps often don't inherit your shell's `PATH` (nvm, for example). If `npx` isn't found, give its full path (`which npx`).

**Claude Code**

```bash
claude mcp add a2a -- npx -y a2a-bridge-for-mcp-clients
```

**Claude Desktop**: `~/Library/Application Support/Claude/claude_desktop_config.json`.
**Cursor**: `~/.cursor/mcp.json`. **Windsurf**: `~/.codeium/windsurf/mcp_config.json`.

```json
{
  "mcpServers": {
    "a2a": { "command": "npx", "args": ["-y", "a2a-bridge-for-mcp-clients"] }
  }
}
```

**VS Code**: `.vscode/mcp.json` or the user-level `mcp.json`.

```json
{
  "servers": {
    "a2a": { "type": "stdio", "command": "npx", "args": ["-y", "a2a-bridge-for-mcp-clients"] }
  }
}
```

**Codex**: `~/.codex/config.toml`. Agent answers often take 20–30 s, so raise the tool timeout.

```toml
[mcp_servers.a2a]
command = "npx"
args = ["-y", "a2a-bridge-for-mcp-clients"]
tool_timeout_sec = 300
```

### Installing globally or from source

`npm install -g a2a-bridge-for-mcp-clients` installs two commands, `a2a-bridge-for-mcp-clients` and the shorter `a2a-bridge`. Use either one in place of `npx -y a2a-bridge-for-mcp-clients` above.

From a checkout: `npm install && npm run build`, then use `node /absolute/path/to/dist/index.js`.

## Tools

Each tool takes an optional `agent` parameter. It lists the configured agents and defaults to the default agent.

| Tool | Purpose |
| --- | --- |
| `ask_agent(agent?, message, contextId?, taskId?)` | Sends a message and waits until the task finishes, needs input, or `A2A_BRIDGE_ASK_TIMEOUT_MS` elapses. Returns the answer plus `agent`/`contextId`/`taskId`. |
| `get_agent_task(agent?, taskId)` | Checks a task that was still running. |
| `cancel_agent_task(agent?, taskId)` | Cancels a running task. |

To continue a conversation, pass the same `agent` and `contextId`. To answer a task in the `input-required` state, also pass `taskId`.

## Agent profiles

Profiles live in `~/.config/a2a-bridge-for-mcp-clients/agents.json`. Use `A2A_BRIDGE_PROFILES` to point elsewhere.
`a2a-bridge agents` lists what's configured.

```json
{
  "default": "rovo",
  "agents": {
    "rovo": { "preset": "rovo" },

    "helper": {
      "description": "Internal helpdesk agent",
      "cardUrl": "https://helper.example.com/.well-known/agent-card.json"
    },

    "keyed": {
      "cardUrl": "https://agent.example.com/.well-known/agent-card.json",
      "auth": { "type": "header", "name": "X-Api-Key", "valueEnv": "A2A_BRIDGE_SECRET_KEYED" }
    },

    "forge-app": {
      "description": "A Forge app's agent exposed through apiRoute",
      "endpoint": { "url": "https://api.atlassian.com/svc/jira/<cloud-id>/apps/<app-id>_<env-id>/a2a", "version": "0.3" },
      "streaming": false,
      "auth": {
        "type": "oauth",
        "clientId": "<3LO client id>",
        "clientSecretEnv": "A2A_BRIDGE_SECRET_FORGE_APP",
        "authorizationEndpoint": "https://auth.atlassian.com/authorize",
        "tokenEndpoint": "https://auth.atlassian.com/oauth/token",
        "scopes": ["read:agent:custom", "offline_access"],
        "authorizeParams": { "audience": "api.atlassian.com", "prompt": "consent" }
      }
    }
  }
}
```

| Field | Meaning |
| --- | --- |
| `preset` | `"rovo"` fills in Rovo's card, auth, quirk and hints. Other fields override it. |
| `cardUrl` | The agent card. It supplies the endpoint, protocol version, streaming support and OAuth hints. |
| `endpoint` | `{ url, version }` for agents without a public card. Overrides the card. |
| `streaming` | Overrides the card's streaming capability. |
| `auth` | Defaults to `{ "type": "oauth" }` (discovery + dynamic client registration). Options: `oauth` with optional `clientId`/`clientSecretEnv` (pre-registered client), `authorizationEndpoint` + `tokenEndpoint` (skips discovery), `scopes`, `issuer`, `resource`, `authorizeParams`; `header` (`name` + `valueEnv`); `none`. |
| `quirks.streamDeltasWithoutAppend` | For agents that stream text deltas with `append: false` while the artifact is still open. The A2A spec says such chunks replace the text, so without this flag only the last chunk would remain. It's on for Rovo (its preset, or any profile whose endpoint host is `a2a.atlassian.com`) and off for everyone else. When a stream looks like this but the flag is off, the bridge logs a hint and keeps following the spec. |
| `forbiddenHint` | Advice appended to 403 errors. |
| `description` | Shown to the model in the tool description. |

Secrets never go in the profile file. `clientSecretEnv` and `valueEnv` name environment variables, and those names must start with `A2A_BRIDGE_SECRET_`. That way a hostile profile can't send arbitrary environment secrets to its endpoint.

The `forge-app` entry illustrates a Forge app that exposes A2A JSON-RPC through `apiRoute`, a design that hasn't been tested yet. Forge functions return a single response, so `streaming` is off and the bridge polls instead.

## How it works

1. **Endpoint.** Reads the agent card, or the profile's `endpoint`, to pick the JSON-RPC endpoint and the protocol version (v0.3 or v1.0).
2. **OAuth discovery.** For OAuth agents, it reads RFC 9728 protected-resource metadata, then RFC 8414 authorization-server metadata, checking the issuer and resource. If that metadata is missing, it falls back to the card's `securitySchemes` and its DCR extension. A profile can also set the OAuth endpoints directly.
3. **Sign-in.** Registers a public client via dynamic client registration, unless the profile names a pre-registered client. Then it runs authorization code + PKCE (S256), with a loopback redirect to `http://127.0.0.1:33418/callback`.
4. **Streaming.** Uses `message/stream` (SSE) when the agent supports it. Streaming keeps each exchange in one request, which avoids per-conversation limits on asynchronous tasks (Rovo has one) and proxy timeouts. If the stream drops before the task settles, the bridge follows the task with `tasks/get`. Otherwise it sends a non-blocking `message/send` and polls.
5. **Credentials.** Keeps credentials per agent in `~/.config/a2a-bridge-for-mcp-clients/credentials/<agent>.json` (mode 0600). They are bound to the agent's issuer, token endpoint and A2A endpoint, refreshed automatically, and retried once after a 401.

The bridge logs only to stderr; stdout carries the MCP protocol.

## Security

Agents may create, edit and delete content with your permissions, and their answers can quote text written by other people. Don't auto-approve `ask_agent`. Read [SECURITY.md](SECURITY.md) for the threat model, how credentials are protected, and how to report vulnerabilities.

## Configuration (env)

| Variable | Default |
| --- | --- |
| `A2A_BRIDGE_PROFILES` | `$XDG_CONFIG_HOME/a2a-bridge-for-mcp-clients/agents.json` (missing file = Rovo only) |
| `A2A_BRIDGE_CREDENTIALS_DIR` | `$XDG_CONFIG_HOME/a2a-bridge-for-mcp-clients/credentials` |
| `A2A_BRIDGE_CALLBACK_PORT` | `33418` (changing it re-registers dynamically registered clients) |
| `A2A_BRIDGE_ASK_TIMEOUT_MS` | `180000` |
| `A2A_BRIDGE_REQUEST_TIMEOUT_MS` | `120000` |
| `A2A_BRIDGE_LOGIN_TIMEOUT_MS` | `300000` |
| `A2A_BRIDGE_SECRET_*` | Secrets referenced by profiles |

Commands: `a2a-bridge [serve]`, `agents`, `login [agent]`, `logout [agent]`.

## Development

```bash
npm test   # tsc --noEmit + node:test (runs the .ts sources directly; needs Node >= 22.18)
```

The integration test (`test/integration.test.ts`) starts a local A2A agent built on the official `@a2a-js/sdk` and drives the bridge through a real MCP client. It covers streaming and polling, v1.0 and v0.3, follow-ups, timeouts, the delta quirk and its hint, and API-key auth.

GitHub Actions (`.github/workflows/ci.yml`) runs the typecheck, the unit tests, the build and an MCP stdio smoke test on Node 22, 24 and 26. It runs on every push to `main` and on every pull request. Renovate (`renovate.json`) keeps dependencies and pinned actions up to date and raises vulnerability fixes immediately.

## Releasing

1. Bump `version` in `package.json` and both versions in `server.json` (a test checks they match). Date the version's heading in `CHANGELOG.md`.
2. Merge that to `main`, then tag and push: `git tag v0.2.0 && git push origin v0.2.0`.
3. The `Release` workflow checks the tag, versions and CHANGELOG, runs the tests, then:
   - publishes to npm with provenance through trusted publishing (no npm token is stored);
   - publishes `server.json` to the MCP Registry, logging in with GitHub's OIDC token;
   - creates the GitHub release from the CHANGELOG section.

It skips any step whose result already exists, so a failed run can be re-run.

One-time setup: on npmjs.com, add a trusted publisher for this package (GitHub Actions, repository `kelemen-marton/a2a-bridge-for-mcp-clients`, workflow `release.yml`, environment `release`), and then disallow token-based publishing. If npm only allows that for an existing package, publish the first version from your machine with `npm publish --access public`. The tag run then skips npm and completes the other steps.

## Trademarks

Atlassian and Rovo are trademarks of Atlassian. This project is independent and isn't affiliated with, sponsored by or endorsed by Atlassian.

## License

[MIT](LICENSE)
