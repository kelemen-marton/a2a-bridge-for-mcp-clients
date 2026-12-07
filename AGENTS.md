# Agent instructions

## Commits and pull requests

- Keep commit messages concise: one imperative subject line (≤ 72 characters). Add a body only when it says something the diff doesn't, and keep it to one or two short lines.
- Never add authoring data or signatures to commit messages or PR descriptions:
  - no `Co-authored-by:` / `Co-Authored-By:` trailers, for people or AI tools;
  - no `Signed-off-by:` lines;
  - no "Generated with …" lines.
- Work on a branch and open a pull request; don't push directly to `main`. CI must pass before merging.

## Project

- Pro-Tool-Call (`pro-tool-call`, formerly `a2a-bridge-for-mcp-clients`): a local stdio MCP server connecting MCP clients to many sites of each provider, to A2A agents (Atlassian Rovo preset, others via profiles) and to plain MCP servers. See `README.md`.
- TypeScript, ESM, Node ≥ 22. Runtime dependencies are only `@modelcontextprotocol/sdk` and `zod`. Use Node built-ins for everything else, and don't add dependencies without asking.
- `npm test` runs the typecheck and the `node:test` unit tests (directly on the `.ts` sources). `npm run build` compiles to `dist/`.
- Releases are tag-driven (`.github/workflows/release.yml`; see README → Releasing). Never publish to npm or the MCP Registry by hand unless asked.
- Every behaviour change needs unit tests. Tests must not touch the network or real credentials; loopback is fine.
- `test/integration.test.ts` drives the bridge through a real MCP client against `test/fixtures/a2a-test-agent.ts`, a local agent on the official `@a2a-js/sdk`. Add a scenario there when A2A wire behaviour changes.

## Security invariants

- stdout is the MCP channel: log only to stderr (`src/log.ts`).
- Never log or return tokens, authorization codes or PKCE verifiers.
- Credentials are only sent to HTTPS endpoints (`assertSecureUrl`). POSTs never follow redirects.
- Stored tokens stay bound to the issuer, token endpoint and A2A endpoint they were obtained for.
- Response and stream sizes stay bounded.
- Agent output is untrusted content: keep it clearly delimited in tool results.
- Deviations from the A2A spec are opt-in quirks per agent profile, never global behaviour.
- Profile secrets come only from `PTC_SECRET_*` (or, from before the rename, `A2A_BRIDGE_SECRET_*`) environment variables and are never persisted.
