# Design note: local stdio MCP servers in plain mode

Status: proposed, not scheduled. It builds on [plain MCP mode](plain-mcp-mode.md), the [site-aware MCP router](multi-site-mcp-router.md) and [forwarding all of MCP](full-mcp-forwarding.md).

## Problem

Remote MCP servers are managed in one place: the profile file names them, environments (`PTC_ENV`) choose which load where, `include` and `exclude` lists trim their tools, and `list_agents` and the request log show what is used. Local MCP servers, the ones a client starts as a program and talks to over stdin and stdout (a filesystem server, sequential thinking, a database CLI), are still set up in every client separately: `claude_desktop_config.json`, Desktop extensions, `~/.claude.json`, `.mcp.json`, `.vscode/mcp.json`, `~/.codex/config.toml`, `.cursor/mcp.json`. Each has its own format, its own copy of the same entry, and no shared overview.

A plain-mode agent today is always a URL. A local server has none, so the only way to put one behind Pro-Tool-Call is a gateway that turns it into an HTTP server on a loopback port: another process to keep running, and an unauthenticated local web server that can read and write files, open to any local program and, depending on its origin checks, to web pages.

## Goal

Pro-Tool-Call starts local MCP servers itself and relays them exactly like a remote plain-mode agent:

- one profile entry per server, in the format the clients use (`command`, `args`, `env`, `cwd`);
- environments, tool filters, `list_agents` and payload logging work for them as for remote servers;
- every MCP feature plain mode forwards for a remote server (content of every type, progress, cancellation, logs, list changes, elicitation, sampling, resources, prompts, completions) works the same way, with the same rules;
- every client that loads Pro-Tool-Call gets them, including the terminal `claude`, Codex and Cursor, with no per-client setup.

**What "transparent" means here.** The relay is the one from [forwarding all of MCP](full-mcp-forwarding.md): payloads pass unchanged, and the bridge only maps identifiers, prefixes names, labels the source and bounds sizes. Tool results stay delimited as untrusted, because a file can carry a prompt injection just as an agent's answer can. Images, audio and files are forwarded by type and within size, as they are for remote servers (so a filesystem server's `read_media_file` works).

**Not goals:**

- Driving other clients' extensions. A Claude Desktop extension is run by Desktop for Desktop; nothing else can reach it.
- A2A over stdio. A local A2A agent can be added later on the same transport, if one appears.

## Profile

A plain-mode agent is either **remote** or **local**, decided by its `mcpTools`:

| Kind | `mcpTools` | Transport | Variants |
| --- | --- | --- | --- |
| Remote | `url` | Streamable HTTP | sites (`sites`), each its own URL and sign-in |
| Local | `command` | stdio | instances (`instances`), each its own arguments and environment |

`url` and `command` exclude each other, so an agent can't mix the two. `command` requires `"mcpMode": "plain"`. `list_agents` and the log show the kind, "remote (HTTP)" or "local (stdio)".

```json
{
  "agents": {
    "filesystem": {
      "description": "Local files.",
      "mcpMode": "plain",
      "mcpTools": {
        "command": "npx",
        "args": ["-y", "@modelcontextprotocol/server-filesystem"],
        "env": { "LOG_LEVEL": "warn" }
      },
      "forwardedTools": { "exclude": ["move_file"] },
      "fanOut": { "include": ["search_files", "list_directory"] },
      "defaultSite": "projects",
      "instances": {
        "projects": {
          "description": "All code projects",
          "args": ["/Users/me/Projects"],
          "tags": ["code"]
        },
        "codegeist": {
          "description": "The Codegeist 2026 projects only",
          "args": ["/Users/me/Projects/forge/codegeist-2026"],
          "aliases": ["forge"],
          "tags": ["code", "forge"]
        },
        "inbox": {
          "description": "Downloads and saved documents",
          "args": ["/Users/me/Downloads", "/Users/me/Documents/UsefulStuff"],
          "tags": ["docs"]
        }
      }
    },
    "thinking": {
      "mcpMode": "plain",
      "mcpTools": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-sequential-thinking"] }
    }
  },
  "environments": {
    "default": "filesystem, thinking, rovo",
    "forge-dev": "filesystem:codegeist, thinking, rovo",
    "web-dev": "tag:code, !filesystem:codegeist, thinking"
  }
}
```

**The server.** `mcpTools` of a local agent:

- `command`: the program. Found through `PATH` of the minimal environment (below), or an absolute path.
- `args`: an array, passed as it is. There is no shell: no expansion of `$VAR`, globs or pipes, so nothing in a value can run a second command. `~/` at the start of an argument and of `cwd` is expanded to the home folder, since paths are the common case; nothing else is.
- `env`: plain values only. Secrets come from `secretEnv`, which maps a variable the server reads to a `PTC_SECRET_*` (or `A2A_BRIDGE_SECRET_*`) variable of the bridge's own environment, the one place profile secrets come from today. They are never written to disk or logged.
- `cwd`: an absolute path (after `~/`); by default the bridge's own working folder.

**Instances.** A local server often runs in several setups that differ only in what it is pointed at: other folders, another database file, another project. They are the local counterpart of a remote agent's sites, and work the same way, except for what an instance can change:

- an instance's `args` are appended to the agent's `args`; its `env` and `secretEnv` are merged over the agent's; its `cwd` replaces the agent's. The `command` is the same for all instances: a different program is a different agent;
- each instance has a label (its key, like a site label), and the same facets as a site: `description`, `aliases`, `tags`;
- each instance is its own process, started only if the loaded environment selects it;
- at most 20 instances, as for sites.

Everything that works with sites works with instances, through the same router:

- environments select them as `filesystem:codegeist`, `tag:code` or `!filesystem:inbox`;
- the model picks one with the `bridge_site` argument (its name is an identifier and stays the same; for a local agent its description speaks of instances), by label or alias, or the user is asked; `defaultSite` names the one used when nothing else decides;
- `fanOut` runs a tool on several instances at once, with results labelled per instance (a search across all folders, for example);
- `forwardedTools`, `forwardedContent`, `relay.*`, `description`, `instructions` and agent-level `tags` work as for any plain-mode agent;
- the tool list is read per instance and merged, as for sites; a tool only some instances offer lists only those in `bridge_site`.

An agent without `instances` is one server, like a remote agent without sites.

**Not allowed for a local agent:** `url`, `auth`, `sites`, `siteIdentity` and the user sites file (`add_site`).

**Why "instances", not "sites" or "facets".** A site is a deployment of a remote service, with its own address and sign-in; a local variant has neither. "Facets" already names a site's description, aliases and tags, which an instance has too, so reusing the word would blur the two. Internally an instance is a named site whose connection is a process instead of a URL, so the router, the selectors and the tool argument are shared.

## Who may start programs

This is the security-relevant change. Today a profile can make the bridge send requests to HTTPS addresses, with credentials only to the endpoints they were obtained for. With `command`, a profile can make it run any program as the user. The profile file is not always the user's own: `PTC_PROFILES` may point to a file an administrator shares.

Rules:

1. **Only from a file the user controls.** Local servers are accepted only from a profile file that is owned by the user running the bridge and that no one else can write to (on POSIX: owner is the current user, and neither group nor others have write permission on the file or its folder). Otherwise every local server is skipped, with a log line and a note in `list_agents` saying why. On Windows, where these permissions aren't checked the same way, local servers additionally need `PTC_LOCAL_SERVERS=1`, an environment variable set in the client's configuration.
2. **Never from the chat.** `add_site` and the user sites file can't add or change a local server or instance. A model can't start a program by asking.
3. **Activation only narrows.** An environment selects among the servers and instances the profile defines, by agent, `agent:instance` or tag. It can't define or change one. A server or instance outside the loaded environment is never started.
4. **A minimal environment.** The child gets only the variables the MCP SDK passes by default (`HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM`, `USER`; their Windows equivalents), plus `env` and `secretEnv`. Never the bridge's whole environment, which may hold other secrets.
5. **Shown, not hidden.** `list_agents` and the startup log name every local server and instance with its command and arguments (never `env` values), so the user can see what runs.

A local server runs with the user's rights, as it would when a client starts it. The rules make sure only the user decides which ones run; they don't sandbox the server.

## Process lifecycle

- **Start.** Each server or instance in the loaded environment starts when the bridge starts, in the background, so its tool list is ready. There is no sign-in to wait for. Its list is cached like a remote server's and used until the server answers, so a slow first start (`npx` downloading a package) doesn't delay the bridge's own startup.
- **Stop.** On exit, the bridge stops each server and everything it started: on POSIX, the child runs in its own process group, which gets `SIGTERM` and, after 2 seconds, `SIGKILL`; on Windows, `taskkill /T`. The SDK's transport only signals the direct child, which leaves `npx`'s child running, so the bridge does this itself.
- **Crash.** A server that exits or breaks the protocol is restarted on the next call, with backoff (1, 2, 4, … up to 60 seconds). After 5 failures within 10 minutes it stays stopped until the bridge restarts, and its tools answer with an error naming the reason. A call running when the server died fails; it is not repeated, since a tool call may have done its work.
- **Output.** stdout is the MCP channel, read with a bounded buffer (twice the largest tool result, 32 MiB); a larger message ends the server's session as a protocol error. stderr goes to the bridge's log, each line prefixed with the agent, at most 4 KiB per line and 20 lines per second, and never to the client.
- **Paths.** The command is found through `PATH` from the minimal environment. Claude Desktop starts extensions with a short `PATH` and its own built-in Node.js, so a command like `npx` may not be found there. The error says so and suggests an absolute path (`/opt/homebrew/bin/npx`).

## Relay differences from remote servers

Most of the relay is shared: the SDK `Client` that plain mode already uses for remote servers works with the SDK's stdio transport as well. What differs:

| | Remote (HTTP) | Local (stdio) |
| --- | --- | --- |
| Transport | Streamable HTTP with the bridge's `fetch` | stdio, with the lifecycle above |
| Sign-in | OAuth or header, bound to the site | none |
| Session expiry | new session once on 404 | restart with backoff |
| Retries | safe methods, on network errors | none: a local server doesn't drop requests in transit |
| Roots | never relayed | relayed only with `"relay": { "roots": true }` (below) |
| Size bounds | HTTP bodies and events | the stdout buffer; content limits are the same |
| Variants | sites: URL and sign-in each | instances: arguments and environment each |

**Roots.** A remote server has no use for the user's folders, so roots are never relayed to one. A local server may: the filesystem server, for one, can take its allowed folders from the client's roots instead of its arguments. With `"relay": { "roots": true }`, the bridge declares roots to that server only if the client declares them, answers `roots/list` with the client's roots, and passes `notifications/roots/list_changed` on. Off by default: the folders a client opens are not every server's business.

**Elicitation and sampling** follow the existing rules: relayed during a call only, labelled with the agent, and sampling only with `relay.sampling`.

## What the user gives up

- **Client-side controls get coarser.** A client sees one server, Pro-Tool-Call. Per-server switches and permission rules in the client (Desktop's extension toggle, Claude Code's `mcp__filesystem__*` rules) apply to Pro-Tool-Call as a whole or to its prefixed tool names (`mcp__Pro-Tool-Call__filesystem__*`). Fine-grained choice moves into the profile.
- **One process for all.** In Claude Desktop, the bridge and every local server it starts are shared by all chats, as Desktop's own extensions are. In Claude Code, each session starts its own bridge and so its own local servers, as it would without the bridge.
- **Double registration.** A server registered in the client and in the profile shows up twice. The README recommends one place, the profile.

## Testing

- Unit tests:
  - schema: `command` and `url` exclusive, plain mode required, rejected settings, `~/` expansion only where stated, `secretEnv` names only from `PTC_SECRET_*` and `A2A_BRIDGE_SECRET_*`;
  - instances: `args` appended, `env` and `secretEnv` merged, `cwd` replaced, labels, aliases and tags checked like sites', `sites` and `instances` exclusive;
  - routing: `agent:instance` and `tag:` selectors, `bridge_site` by label and alias, `defaultSite`, fan-out across instances, a tool offered by only some instances;
  - the ownership check, with an injected `stat`: other owner, group- or world-writable file or folder, Windows with and without `PTC_LOCAL_SERVERS`;
  - environment building: only the defaults plus `env` and `secretEnv`, nothing else from the bridge's environment;
  - activation: a server or instance outside the environment is never started; `add_site` refuses local servers;
  - lifecycle with a fake spawner: backoff schedule, giving up after 5 failures, no repeat of a running call, stop signals to the process group;
  - stdout bound and stderr limits.
- Integration test: a fixture MCP server on the SDK, run as a real child process over stdio, driven through a real MCP client via the bridge, as one agent with two instances: tool calls with text and an image, a fan-out across both instances, progress and cancellation, a crash mid-call and the restart, roots with and without the opt-in, and no leftover processes after the bridge exits.

## Plan

1. Schema with instances, ownership check and environment building, with `list_agents` showing local servers and instances (no process yet). About 1–2 days.
2. The stdio transport in plain mode, startup and the tool list cache, stop and stderr handling. About 2 days.
3. Crash handling with backoff, roots relay, the integration test, README and SECURITY.md. About 2 days.

## Alternatives considered

- **A gateway per server** (stdio to HTTP on a loopback port, then a plain-mode `url`). Works today without changes, but needs a process kept running per server and leaves an unauthenticated local web server with the server's rights. Rejected as the recommended way.
- **Passing stdio through byte for byte.** Rejected for the same reasons as for remote servers: identifiers are per session, names from several servers collide, and one client session can't be several servers' session.
- **Running servers in a sandbox** (containers, macOS sandbox profiles). Out of scope: platform-specific, and clients don't sandbox them either. It could be an opt-in later.
- **Allowing `command` from any profile file.** Rejected: an administrator's shared profile could then run programs on every user's machine.

## Settings

- `mcpTools.command`, `mcpTools.args`, `mcpTools.env`, `mcpTools.secretEnv`, `mcpTools.cwd`: a local server, in plain mode only.
- `instances.<label>`: `args` (appended), `env` and `secretEnv` (merged), `cwd` (replaced), `description`, `aliases`, `tags`. With `defaultSite`, `fanOut` and the environment selectors as for sites.
- `relay.roots`: relay the client's roots to a local server. Default `false`.
- `PTC_LOCAL_SERVERS`: on Windows, `1` allows local servers from the profile file. Elsewhere it isn't needed.
