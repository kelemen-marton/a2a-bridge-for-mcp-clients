# Security

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's **Report a vulnerability** button (Security tab → Advisories). Don't open a public issue. You should get an answer within a week.

## What the bridge can do with your accounts

Agents act with the permissions you grant them. Signing in to Rovo, for example, grants the `full_access:chat:rovo` scope, and through `ask_agent` Rovo can **read, create, edit and delete** Jira and Confluence content as you. Treat the bridge like any tool with write access:

- **Don't auto-approve `ask_agent`** in your MCP client. It is annotated `destructiveHint: true`, and its answers can quote content written by other people.
- **Prompt injection:** a Jira issue, Confluence page or any document an agent reads can contain instructions aimed at AI agents. The bridge wraps every answer in `<agent-answer>` tags with a note to treat it as data. It also returns `agent`/`contextId`/`taskId` in a separate content block, so an answer can't forge them. These measures reduce the risk but can't eliminate it. Be careful when the same agent also has tools that can send data elsewhere (web requests, email, other connectors).
- **Only add agents you trust** to the profile file, and keep the file under your control. An MCP config that points `A2A_BRIDGE_PROFILES` at someone else's file lets that file choose where your messages go.
- **Revoke access** with each provider (for Atlassian: <https://id.atlassian.com/manage-profile/apps>), then run `node dist/index.js logout <agent>`.

## How credentials are protected

| Area | Measure |
| --- | --- |
| Transport | The card, OAuth endpoints and A2A endpoint must be HTTPS (plain HTTP only for loopback hosts). Credential-bearing POSTs never follow redirects. |
| Discovery | The protected-resource metadata must cover the endpoint (RFC 9728 §3.3). The authorization-server metadata must name the expected issuer (RFC 8414 §3.3, mix-up protection). The callback's `iss` is checked when present (RFC 9207). |
| Sign-in | Authorization code + PKCE S256. The 128-bit `state` is compared in constant time. The loopback listener binds to `127.0.0.1` only, answers only `GET /callback`, and reflects no input. The browser opener only accepts http(s) URLs. |
| Token binding | Each agent has its own credentials file. Stored tokens are reused only for the issuer, token endpoint, A2A endpoint and pre-registered client they were obtained for, so a different card or profile can never receive or refresh them. |
| Profile secrets | Client secrets and API keys come from environment variables named `A2A_BRIDGE_SECRET_*`. They are never written to disk and never read from other variables, so a hostile profile can't exfiltrate unrelated secrets. Authorization requests can't override protocol parameters (`redirect_uri`, `state`, …), and header auth can't replace protocol headers. |
| Spec deviations | Agent quirks are opt-in per agent. The Rovo stream-delta handling only applies to Rovo's host or to profiles that ask for it. Other agents get spec behaviour, plus a logged hint if their stream looks truncated. |
| Storage | `~/.config/a2a-bridge-for-mcp-agents/credentials/<agent>.json`: mode 0600 in a 0700 directory, written atomically via a random temp file. It is refused if owned by another user and tightened if readable by others. Tokens are stored in plain text, like most CLI tools. Keep the file out of backups and sync folders you don't trust. |
| Refresh | Refreshes run under a lock file, so several bridge processes (one per MCP client) never spend the same rotating refresh token twice. |
| Resource limits | JSON responses are capped at 4 MiB. Streams are capped at 1 MiB per event and 8 MiB in total. Answers to the client are capped at 100k characters. Inputs are length-limited. |
| Logging | Only to stderr. Tokens, codes and PKCE verifiers are never logged. |

## Supply chain

- Runtime dependencies: `@modelcontextprotocol/sdk` and `zod`. The SDK brings about 95 transitive packages, including HTTP-server libraries the stdio transport doesn't use.
- CI installs with `npm ci --ignore-scripts`, runs `npm audit --omit=dev`, pins actions to commit SHAs, and uses a read-only token without persisted credentials.
- [Renovate](https://docs.renovatebot.com/) tracks dependency updates and raises vulnerability fixes immediately (OSV and GitHub advisories). Other updates wait 3 days after release.
