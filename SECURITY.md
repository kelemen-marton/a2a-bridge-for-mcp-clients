# Security

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's **Report a vulnerability** button (Security tab → Advisories). Don't open a public issue. You should get an answer within a week.

## What the bridge can do with your accounts

Agents act with the permissions you grant them. Signing in to Rovo, for example, grants the `full_access:chat:rovo` scope, and through `ask_agent` Rovo can **read, create, edit and delete** Jira and Confluence content as you. Treat the bridge like any tool with write access:

- **Don't auto-approve `ask_agent`** in your MCP client. It is annotated `destructiveHint: true`, and its answers can quote content written by other people.
- **Prompt injection:** a Jira issue, Confluence page or any document an agent reads can contain instructions aimed at AI agents. The bridge wraps every answer in `<agent-answer>` tags with a note to treat it as data. It also returns `agent`/`site`/`account`/`contextId`/`taskId` in a separate content block, one line per value with newlines and control characters removed, so neither an answer nor an agent-chosen id can forge them. Error messages from agents are cut to one short line. These measures reduce the risk but can't eliminate it. Be careful when the same agent also has tools that can send data elsewhere (web requests, email, other connectors).
- **Only add agents you trust** to the profile file, and keep the file under your control. An MCP config that points `A2A_BRIDGE_PROFILES` at someone else's file lets that file choose where your messages go.
- **Revoke access** with each provider (for Atlassian: <https://id.atlassian.com/manage-profile/apps>), then run `a2a-bridge logout <agent>`.

## How credentials are protected

| Area | Measure |
| --- | --- |
| Transport | The card, OAuth endpoints and A2A endpoint must be HTTPS. Plain HTTP is allowed only for loopback hosts, and a URL learned from an HTTPS card or server (endpoint, authorization server, token endpoint) may not downgrade to it. Credential-bearing requests never follow redirects. |
| Discovery | The protected-resource metadata must cover the endpoint (RFC 9728 §3.3). The authorization-server metadata must state its issuer, and it must be the expected one (RFC 8414 §3.3, mix-up protection). The callback's `iss` is checked when present (RFC 9207). |
| Sign-in | Authorization code + PKCE S256. The 128-bit `state` is compared in constant time. The loopback listener binds to loopback addresses only (`127.0.0.1`, plus `::1` for a `localhost` callback), answers only `GET` on the callback path, and reflects no input. With an https callback (paste mode), the pasted address must be exactly that callback, with the right `state` and `iss`; it is only offered in the terminal `login`. The browser opener only accepts http(s) URLs. |
| Changed cards | A refreshed card that names another endpoint origin or authorization server is not adopted mid-session. When the card has changed (e.g. at startup), a saved sign-in for the old endpoint or authorization server is neither used, overwritten nor replaced by an automatic sign-in: the tool call fails and only an explicit `login` replaces it. A new client registration is saved only together with the tokens of a successful sign-in. |
| Saved conversations | `_sessions.json` in the credentials directory (same protections) holds, per conversation the client started: agent, site, routing, ids, task states, and the first 80 characters of the first message as a title. Entries expire after 30 days (at most 500 kept). No tokens or answers are stored. Delete the file to forget them. |
| Authenticated cards | Without a public `cardUrl`, the card next to the endpoint (`<endpoint>/.well-known/agent-card.json`) is fetched with the agent's credentials, on the endpoint's origin by construction and without redirects; then the extended card (`GetExtendedAgentCard`) when advertised. Both supply skills, capabilities and descriptions only; endpoints and security schemes always come from the profile or public card, so they cannot redirect credentials. |
| Tracing | Each A2A request carries a W3C `traceparent` with a random trace id per tool call (no user data). A `traceparent` the MCP client sends is continued, so agents see the client's trace id; clients that keep one trace per session make requests correlatable across agents. |
| Token binding | Each agent (and each of its sites) has its own credentials file. Stored tokens are reused only for the issuer, token endpoint, A2A endpoint and pre-registered client they were obtained for, so a different card or profile can never receive or refresh them. Tokens are sent only to the endpoint's origin: a v1.0 tenant interface on another origin is not used. |
| Atlassian sites | For Atlassian sign-ins only, the bridge reads the token's site, organization and account claims locally (display and a guard against signing in to the wrong site, not authentication). A site's cloud id comes from its public `/_edge/tenant_info`, without redirects and without quoting the response; IP literals and local names are refused. Registered sites (profile `sites` or `login --site`, custom domains included) are matched by name without a lookup; only a site name the model passes for an agent with no registered sites is looked up, and only on `*.atlassian.net`. The account's display name comes from `https://api.atlassian.com/me` once per sign-in, the only request besides the agent that carries the token. |
| Profile secrets | Client secrets and API keys come from environment variables named `A2A_BRIDGE_SECRET_*`. A client secret is only sent to a token endpoint the profile names, never to a discovered one. They are never written to disk and never read from other variables, so a hostile profile can't exfiltrate unrelated secrets. Authorization requests can't override protocol parameters (`redirect_uri`, `state`, …), and header auth can't replace protocol headers. |
| Spec deviations | Agent quirks are opt-in per agent. The Rovo stream-delta handling only applies to Rovo's host or to profiles that ask for it. Other agents get spec behaviour, plus a logged hint if their stream looks truncated. |
| Storage | `~/.config/a2a-bridge-for-mcp-clients/credentials/<agent>[@<site>].json`: mode 0600 in a 0700 directory, written atomically via a random temp file. It is refused if owned by another user and tightened if readable by others. Tokens are stored in plain text, like most CLI tools. Keep the file out of backups and sync folders you don't trust. |
| Refresh | Refreshes run under a lock file, so several bridge processes (one per MCP client) never spend the same rotating refresh token twice. The lock holds an owner token, so a process only removes its own lock, and a stale lock (crashed holder) is broken by renaming it, so only one waiter can break it. Moving a sign-in to a site's file happens under the same lock. |
| Resource limits | JSON responses are capped at 4 MiB. Streams are capped at 1 MiB per event and 8 MiB in total. Answers to the client are capped at 100k characters, error results at 2,000. Inputs are length-limited. A poll runs at most a few seconds past the ask timeout. |
| Logging | Only to stderr, with control characters (terminal escapes) removed from remote text. Tokens, codes and PKCE verifiers are never logged. |

## Supply chain

- Runtime dependencies: `@modelcontextprotocol/sdk` and `zod`. The SDK brings about 95 transitive packages, including HTTP-server libraries the stdio transport doesn't use.
- CI installs with `npm ci --ignore-scripts`, runs `npm audit --omit=dev`, pins actions to commit SHAs, and uses a read-only token without persisted credentials.
- [Renovate](https://docs.renovatebot.com/) tracks dependency updates and raises vulnerability fixes immediately (OSV and GitHub advisories). Other updates wait 3 days after release.
