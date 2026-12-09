# Design note: local stdio MCP servers in plain mode

Status: implemented in 0.7.0 (all four steps of the plan below); placeholders in `args`, `env` and `cwd` followed in 0.9.0. It builds on [plain MCP mode](plain-mcp-mode.md), the [site-aware MCP router](multi-site-mcp-router.md) and [forwarding all of MCP](full-mcp-forwarding.md).

## Problem

Remote MCP servers are managed in one place: the profile file names them, environments (`PTC_ENV`) choose which load where, `include` and `exclude` lists trim their tools, and `list_agents` and the request log show what is used. Local MCP servers, the ones a client starts as a program and talks to over stdin and stdout (a filesystem server, sequential thinking, a database CLI), are still set up in every client separately: `claude_desktop_config.json`, Desktop extensions, `~/.claude.json`, `.mcp.json`, `.vscode/mcp.json`, `~/.codex/config.toml`, `.cursor/mcp.json`. Each has its own format, its own copy of the same entry, and no shared overview.

A plain-mode agent today is always a URL. A local server has none, so the only way to put one behind Pro-Tool-Call is a gateway that turns it into an HTTP server on a loopback port: another process to keep running, and an unauthenticated local web server that can read and write files, open to any local program and, depending on its origin checks, to web pages.

## Goal

Pro-Tool-Call starts local MCP servers itself and relays them like a remote plain-mode agent, without the multi-site routing:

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

| Kind | `mcpTools` | Transport | Variants | Who picks the variant |
| --- | --- | --- | --- | --- |
| Remote | `url` | Streamable HTTP | sites, each its own URL and sign-in | the model, per call (`bridge_site`), or the user when asked |
| Local | `command` | stdio | instances, each its own parameters | the environment, once |

`url` and `command` exclude each other, so an agent can't mix the two. `command` requires `"mcpMode": "plain"`. `list_agents` and the log show the kind, "remote (HTTP)" or "local (stdio)".

### The server

The agent describes the program once, with the parameters every setup shares:

```json
"agents": {
  "filesystem": {
    "description": "Local files.",
    "mcpMode": "plain",
    "mcpTools": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem"]
    },
    "forwardedTools": { "exclude": ["move_file"] }
  },
  "thinking": {
    "mcpMode": "plain",
    "mcpTools": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-sequential-thinking"] }
  }
}
```

- `command`: the program. Found through `PATH` of the minimal environment (below), or an absolute path.
- `args`: an array, passed as it is. There is no shell: no expansion of `$VAR`, globs or pipes, so nothing in a value can run a second command. `~/` at the start of an argument and of `cwd` is expanded to the home folder, since paths are the common case. Placeholders (`${workspaceFolder}`, `${NAME}`, `${NAME:-fallback}`) are filled by the bridge itself when the server starts, each into the one value it is in, so a filled value can't split into more arguments or start a command; a value whose placeholder is unset is left out, and `PTC_SECRET_*` can't be used (see the README's Placeholders).
- `env`: plain values only. Secrets come from `secretEnv`, which maps a variable the server reads to a `PTC_SECRET_*` (or `A2A_BRIDGE_SECRET_*`) variable of the bridge's own environment, the one place profile secrets come from today. They are never written to disk or logged.
- `cwd`: an absolute path (after `~/`); by default the bridge's own working folder.
- `forwardedTools`, `forwardedContent`, `relay.*`, `description`, `instructions` and `tags` work as for any plain-mode agent.
- Not allowed: `auth`, `sites`, `siteIdentity`, `defaultSite`, `fanOut`, and the user sites file (`add_site`).

### Instances: the server's parameters per environment

Each server takes its own parameters: the filesystem server one or more folders, a database server a file and perhaps a read-only flag. Setups of the same server differ only in these, never in the program. Onboarding a setup means adding it to the environment that uses it, with its parameters:

```json
"environments": {
  "default": {
    "select": "filesystem, thinking, rovo",
    "instances": {
      "filesystem": { "args": ["~/Projects", "~/Downloads", "~/Documents/UsefulStuff"] }
    }
  },
  "forge-dev": {
    "select": "filesystem, thinking, rovo",
    "instances": {
      "filesystem": { "args": ["~/Projects/forge"] }
    }
  },
  "grafana-test": "grafana-test, thinking"
}
```

- An instance's `args` are added after the agent's, which fits the usual shape of options first and the variable part last. With `"inheritArgs": false` they replace the agent's instead, for a server whose variable part isn't at the end. Optional parameters are simply present in one instance and absent in another.
- Its `env` and `secretEnv` are merged over the agent's; its `cwd` replaces the agent's.
- An environment runs **one** instance of each local agent it selects. A local agent selected without an instance runs with the agent's own parameters alone.
- Environments that share a setup can name it once on the agent, under `instances`, and select it as `filesystem:inbox`; an environment's own definition and a named one can't both apply to the same agent, and the profile is refused if they do. Named instances are a convenience: they never run side by side.
- An environment given as a string (`"grafana-test, thinking"`) stays valid. The object form, `{ "select": …, "instances": … }`, is the one the [model and effort note](subagent-export.md) also uses; whichever is built first introduces it.

A named instance shared by several environments, next to one environment that brings its own:

```json
"agents": {
  "filesystem": {
    "mcpMode": "plain",
    "mcpTools": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem"] },
    "instances": {
      "inbox": {
        "args": ["-y", "@modelcontextprotocol/server-filesystem@2026.1.0", "~/Downloads", "~/Documents/UsefulStuff"],
        "inheritArgs": false
      }
    }
  }
},
"environments": {
  "default": "filesystem:inbox, thinking, rovo",
  "meta-inf-dev": "filesystem:inbox, rovo",
  "forge-dev": {
    "select": "filesystem, thinking, rovo",
    "instances": { "filesystem": { "args": ["~/Projects/forge"] } }
  }
}
```

| `PTC_ENV` | Runs |
| --- | --- |
| `default`, `meta-inf-dev` | `npx -y @modelcontextprotocol/server-filesystem@2026.1.0 ~/Downloads ~/Documents/UsefulStuff` |
| `forge-dev` | `npx -y @modelcontextprotocol/server-filesystem ~/Projects/forge` |

`inbox` sets `inheritArgs: false` because it pins another version of the package, which sits in the middle of the command line, not at its end. Without it, its folders would simply follow the agent's two arguments. Both environments that use `inbox` select it by name, as a string; `forge-dev` needs the object form only because it brings its own parameters.

**No site machinery for local servers.** With one instance per agent per environment, there is nothing for the model to choose: no `bridge_site` argument, no question to the user, no fan-out and no tool lists merged across variants. Tool names and descriptions stay as the server publishes them, apart from the prefix. The multi-site router stays remote-only; what local and remote plain mode share is the relay below it.

**Why "instances".** A site is a deployment of a remote service, with its own address and sign-in; a local setup has neither. "Facets" already names a site's description, aliases and tags. "Instance" says what it is: one running setup of the server.

### Adding local servers from the command line

Editing JSON by hand is the baseline. Two commands write the same entries for the user, never from the chat:

```bash
ptc agents add filesystem --description "Local files." -- npx -y @modelcontextprotocol/server-filesystem
ptc instances add filesystem inbox --no-inherit-args -- -y @modelcontextprotocol/server-filesystem@2026.1.0 ~/Downloads ~/Documents/UsefulStuff
ptc instances add filesystem --environment forge-dev -- ~/Projects/forge
```

- `ptc agents add <agent> [--description …] [--var NAME=value] [--secret-var NAME=PTC_SECRET_…] [--cwd …] -- <command> [args…]` adds a local agent with its command and shared parameters.
- `ptc instances add <agent> <name> …` adds a named instance on the agent; `ptc instances add <agent> --environment <environment> …` adds the environment's own instance and puts the agent in its `select`, turning a string environment into the object form. Both take `--var NAME=value`, `--secret-var`, `--cwd` and `--no-inherit-args`, with the parameters after `--`.
- Everything after `--` is stored as given, one array item per word; the shell has already split it, and the bridge never runs a shell.
- Each command reads the profile file, applies the change, validates the whole file with the same schema the server uses, shows the change, and writes it only after the user confirms (or with `--yes`). The previous file is kept as `agents.json.bak`, and the new one keeps its mode.
- They refuse to write a profile file the user doesn't own, the same rule that decides whether local servers run at all (see below), and refuse a name that already exists unless `--replace` is given.
- `ptc agents list` (or `ptc agents`) shows each local agent with the command line every environment resolves it to.

### Onboarding, compared

- **A local server:** only in the profile file, by hand or with `ptc agents add` and `ptc instances add`. Add the agent once, then its parameters to each environment that uses it. The next start of the bridge runs it; there is no sign-in.
- **A remote site:** either in the profile file, or from the chat with `add_site`, which asks the user to confirm and saves the site in the user sites file. Its first use signs in through the browser. That stays as it is.

## Who may start programs

This is the security-relevant change. Today a profile can make the bridge send requests to HTTPS addresses, with credentials only to the endpoints they were obtained for. With `command`, a profile can make it run any program as the user. The profile file is not always the user's own: `PTC_PROFILES` may point to a file an administrator shares.

Rules:

1. **Only from a file the user controls.** Local servers are accepted only from a profile file that is owned by the user running the bridge and that no one else can write to (on POSIX: owner is the current user, and neither group nor others have write permission on the file or its folder). Otherwise every local server is skipped, with a log line and a note in `list_agents` saying why. On Windows, where these permissions aren't checked the same way, local servers additionally need `PTC_LOCAL_SERVERS=1`, an environment variable set in the client's configuration.
2. **Never from the chat.** `add_site` and the user sites file can't add or change a local server or instance. A model can't start a program by asking.
3. **Only what the loaded environment selects runs.** An environment's instances are part of the profile file and fall under rule 1. A local agent the loaded environment doesn't select is never started.
4. **A minimal environment.** The child gets only the variables the MCP SDK passes by default (`HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM`, `USER`; their Windows equivalents), plus `env` and `secretEnv`. Never the bridge's whole environment, which may hold other secrets.
5. **Shown, not hidden.** `list_agents` and the startup log name every local server and instance with its command and arguments (never `env` values), so the user can see what runs.

A local server runs with the user's rights, as it would when a client starts it. The rules make sure only the user decides which ones run; they don't sandbox the server.

## Process lifecycle

- **Start.** Each server or instance in the loaded environment starts when the bridge starts, in the background, so its tool list is ready. There is no sign-in to wait for. Its list is cached like a remote server's and used until the server answers, so a slow first start (`npx` downloading a package) doesn't delay the bridge's own startup.
- **Stop.** On exit, the bridge stops each server and everything it started: on POSIX, the child runs in its own process group, which gets `SIGTERM` and, after 2 seconds, `SIGKILL`; on Windows, `taskkill /T`. The SDK's transport only signals the direct child, which leaves `npx`'s child running, so the bridge does this itself.
- **Crash.** A server that exits or breaks the protocol is restarted on the next call, with backoff (after 1, 2, 4 and 8 seconds). After 5 failures within 10 minutes it stays stopped until the bridge restarts, and its tools answer with an error naming the reason. A call running when the server died fails; it is not repeated, since a tool call may have done its work.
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
| Variants | sites, chosen per call; fan-out | one instance per environment; no choice, no fan-out |

**Roots.** A remote server has no use for the user's folders, so roots are never relayed to one. A local server may: the filesystem server, for one, can take its allowed folders from the client's roots instead of its arguments. With `"relay": { "roots": true }`, the bridge declares roots to that server only if the client declares them, answers `roots/list` with the client's roots, and passes `notifications/roots/list_changed` on. Off by default: the folders a client opens are not every server's business.

**Elicitation and sampling** follow the existing rules: relayed during a call only, labelled with the agent, and sampling only with `relay.sampling`.

## What the user gives up

- **Client-side controls get coarser.** A client sees one server, Pro-Tool-Call. Per-server switches and permission rules in the client (Desktop's extension toggle, Claude Code's `mcp__filesystem__*` rules) apply to Pro-Tool-Call as a whole or to its prefixed tool names (`mcp__Pro-Tool-Call__filesystem__*`). Fine-grained choice moves into the profile.
- **One process for all.** In Claude Desktop, the bridge and every local server it starts are shared by all chats, as Desktop's own extensions are. In Claude Code, each session starts its own bridge and so its own local servers, as it would without the bridge.
- **Double registration.** A server registered in the client and in the profile shows up twice. The README recommends one place, the profile.

## Testing

- Unit tests:
  - schema: `command` and `url` exclusive, plain mode required, rejected settings, `~/` expansion only where stated, `secretEnv` names only from `PTC_SECRET_*` and `A2A_BRIDGE_SECRET_*`;
  - instances: `args` appended or replaced with `inheritArgs: false`, `env` and `secretEnv` merged, `cwd` replaced; an environment's own instance, a named one selected as `agent:name`, and the agent's own parameters when none is given; both at once refused; string and object environments;
  - no site machinery: no `bridge_site`, `defaultSite` or `fanOut` for a local agent;
  - the ownership check, with an injected `stat`: other owner, group- or world-writable file or folder, Windows with and without `PTC_LOCAL_SERVERS`;
  - environment building: only the defaults plus `env` and `secretEnv`, nothing else from the bridge's environment;
  - activation: a local agent outside the environment is never started; `add_site` refuses local servers;
  - lifecycle with a fake spawner: backoff schedule, giving up after 5 failures, no repeat of a running call, stop signals to the process group;
  - stdout bound and stderr limits;
  - the CLI: each command's result on a temp profile, validation before writing, the backup and kept mode, refusal on another owner, on an existing name without `--replace`, and without confirmation;
- Integration test: a fixture MCP server on the SDK, run as a real child process over stdio, driven through a real MCP client via the bridge, in two environments with different parameters: tool calls with text and an image, progress and cancellation, a crash mid-call and the restart, roots with and without the opt-in, and no leftover processes after the bridge exits.

## Plan

1. Schema, environment instances, ownership check and environment building, with `list_agents` showing local servers and their resolved parameters (no process yet). About 1 day.
2. The stdio transport in plain mode, startup and the tool list cache, stop and stderr handling. About 2 days.
3. Crash handling with backoff, roots relay, the integration test, README and SECURITY.md. About 2 days.
4. `ptc agents add`, `ptc instances add` and `ptc agents list`. About 1 day.

## Alternatives considered

- **A gateway per server** (stdio to HTTP on a loopback port, then a plain-mode `url`). Works today without changes, but needs a process kept running per server and leaves an unauthenticated local web server with the server's rights. Rejected as the recommended way.
- **Passing stdio through byte for byte.** Rejected for the same reasons as for remote servers: identifiers are per session, names from several servers collide, and one client session can't be several servers' session.
- **Running servers in a sandbox** (containers, macOS sandbox profiles). Out of scope: platform-specific, and clients don't sandbox them either. It could be an opt-in later.
- **Allowing `command` from any profile file.** Rejected: an administrator's shared profile could then run programs on every user's machine.

## Settings

- `mcpTools.command`, `mcpTools.args`, `mcpTools.env`, `mcpTools.secretEnv`, `mcpTools.cwd`: a local server, in plain mode only.
- `environments.<name>.instances.<agent>`, or a named `instances.<name>` on the agent: `args` (added after the agent's, or replacing them with `inheritArgs: false`), `env` and `secretEnv` (merged), `cwd` (replaced).
- `relay.roots`: relay the client's roots to a local server. Default `false`.
- `PTC_LOCAL_SERVERS`: on Windows, `1` allows local servers from the profile file. Elsewhere it isn't needed.
