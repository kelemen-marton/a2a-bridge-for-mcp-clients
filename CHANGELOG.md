# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [0.2.0] - Unreleased

First public release.

### Added

- `ask_agent`, `get_agent_task` and `cancel_agent_task` MCP tools. Each takes an `agent` parameter listing the configured agents.
- Agent profiles (`agents.json`). Each agent is reached through its card or an explicit endpoint, and authenticates with OAuth (discovery and dynamic client registration, or a pre-registered client), a header secret, or nothing. A built-in Atlassian Rovo preset makes Rovo the only agent when there is no profile file.
- The A2A client: v0.3 and v1.0, JSON-RPC, SSE streaming with a polling fallback, and follow-ups through `contextId` and `taskId`.
- OAuth: RFC 9728/8414 discovery, RFC 7591 dynamic client registration, PKCE (S256), loopback redirect, refresh under a cross-process lock, and credentials per agent bound to their issuer, token endpoint and endpoint.
- An opt-in `streamDeltasWithoutAppend` quirk for agents (such as Rovo) that stream deltas with `append: false`, plus a logged hint when another agent's stream looks like that.
- CLI commands: `agents`, `login [agent] [--site <host>]`, `logout [agent] [--site <host>]`, `help` (`--help`, `-h`) and `--version`. They are available as `a2a-bridge-for-mcp-clients` and the shorter `a2a-bridge`.
- Agent addressing: profile `targets` are reached through `/name` and `@name` aliases or the `target` parameter of `ask_agent`. The bridge picks the most standard route the agent advertises: another profile (its own card), a v1.0 `tenant`, a declared extension, or else a text instruction. Profile and target `metadata` is added to every message as a last-resort custom channel.
- v1.0 interface tenants: the bridge sends the selected interface's `tenant` on every request, as the spec requires.
- Skills: `get_agent_skills` lists an agent's skills and their input schemas, and `ask_agent` takes `skill` and `input`. Structured input is sent as a typed `data` part when the agent declares the proposed Media Type Schemas extension (a2aproject/A2A#2396) and speaks v1.0 or later; otherwise the skill and input go into the message text.
- A2A 1.1 (release candidate) support: `1.1` interfaces and `A2A-Version: 1.1`, the task `timeline` and `generation`, `messageUpdate` and `StreamError` stream payloads; unknown stream payloads are skipped.
- `list_agents` tool: the configured agents with their skill names (from public cards), sites, sign-in state and accounts.
- Sites: every answer names the site and account it comes from (`site`, `organization`, `account`); the account name comes from Atlassian's `/me` once per sign-in. For Atlassian the site is read from the token and checked against the site's public `tenant_info`, once per sign-in. An agent can have several sites (custom domains included; a renamed site keeps its sign-in), each with its own sign-in: `login --site <host>` adds one (profiles can also list `sites`); `ask_agent`, `get_agent_task` and `cancel_agent_task` take `site`, and also find it in the conversation or the message, or ask the user through MCP elicitation.
- `server.json` for the official MCP Registry.

- Retries with exponential backoff and jitter (honouring `Retry-After`) for task reads, cancels and metadata fetches; message sends are retried only on 429.
- W3C Trace Context: one `traceparent` trace per tool call, shown as `trace:` in the answer's metadata and in log lines; a client-sent `_meta.traceparent` is continued.
- Agent cards are re-read in the background after `A2A_BRIDGE_CARD_TTL_MS` (default 1 hour); a card naming another endpoint origin or authorization server is not adopted mid-session.
- Saved conversations (`_sessions.json`, private): follow-ups, polls and cancels find their agent, site and routing after restarts; `list_agent_tasks` lists them with refreshed task states; a reply to a waiting task carries its `taskId`, a message naming an ended task starts a new one in the same conversation, and tasks the agent no longer knows are marked lost.
- `get_agent_task` can `wait` until the task settles; a dropped stream is re-attached with `SubscribeToTask` (`tasks/resubscribe`) before polling.
- Agent cards for agents without a public card (e.g. Forge `apiRoute`): `<endpoint>/.well-known/agent-card.json` fetched with the agent's credentials, then the authenticated extended card (`GetExtendedAgentCard`) when advertised or when there is no card; they supply skills and capabilities, never endpoints.
- Endpoint URLs may contain `{site}` and `{cloudId}`, filled per site.
- Configurable OAuth callback (`auth.redirectUri`): loopback on `127.0.0.1`, `localhost` (IPv4 and IPv6) or `[::1]`, or an https callback in paste mode, where `login` asks for the address the browser was sent to.
- CI on Windows and macOS as well as Linux; an end-to-end OAuth test against a mock authorization server (discovery, registration, PKCE, refresh rotation, re-login).

### Security

- HTTPS-only endpoints (loopback excepted). Credential-bearing POSTs never follow redirects. Response and stream sizes are bounded.
- Agent answers are wrapped as untrusted content, and their IDs come back in a separate block.
- Profile secrets are read only from `A2A_BRIDGE_SECRET_*` environment variables and never written to disk. A client secret requires the profile to name the authorization and token endpoints.
- Tokens go only to the endpoint's origin (tenant interfaces elsewhere are skipped). URLs learned from HTTPS sources cannot downgrade to cleartext loopback. Authorization-server metadata must state its issuer.
- Site lookups follow no redirects, quote no responses and refuse IP literals and local names; an unregistered site name from a tool call is only looked up on `*.atlassian.net` (registered custom domains are unaffected). Token claims are read only for Atlassian sign-ins.
- Metadata values are single lines, agent error messages are cut to one line, error results to 2,000 characters, and remote text is stripped of control characters before logging.
- A saved sign-in is never overwritten or replaced by an automatic sign-in when the agent's endpoint or authorization server changed; that needs `login`. New client registrations are saved only after a successful sign-in. Releases run tests in a job without publishing permissions.
- Saved conversations are schema-checked and size-capped, keyed by site, never store interface URLs, keep only ids in the accepted form, and are listed per MCP client. `list_agent_tasks` never starts a sign-in; an automatic `taskId` is attached only after the agent confirms the task still waits; the card chain does not mask sign-in failures. A taken IPv6 port fails a `localhost` callback; a paste-mode timeout closes the prompt.
- Lock files carry an owner token and stale locks are broken atomically; moving a sign-in to a site runs under the lock.

[0.2.0]: https://github.com/kelemen-marton/a2a-bridge-for-mcp-clients/releases/tag/v0.2.0
