/** The CLI's help page: commands, MCP tools, files and environment variables. */
import type { Config } from './config.ts';
import { CLI_NAME, DESCRIPTION, DISPLAY_NAME, REPOSITORY_URL, VERSION } from './meta.ts';

/** The MCP tools the server registers, in order; a test keeps this in step with server.ts. */
export const TOOLS: ReadonlyArray<{ name: string; params: string; summary: string }> = [
  {
    name: 'ask_agent',
    params: 'message, agent?, target?, site?, skill?, input?, contextId?, taskId?',
    summary: 'Send a message to an agent and wait for the answer.',
  },
  { name: 'list_agents', params: '', summary: 'Integrations (A2A agents with their skill names, MCP servers, local servers) with their sites, sign-in state and account.' },
  {
    name: 'list_agent_tasks',
    params: 'agent?, site?, unfinished?, refresh?, limit?',
    summary: 'Conversations this client started (kept across restarts), with their tasks\' current state.',
  },
  { name: 'get_agent_skills', params: 'agent?, target?', summary: "An agent's skills, with input schemas where published." },
  { name: 'get_agent_task', params: 'taskId, agent?, target?, site?, wait?, history?', summary: 'Check a task, optionally waiting until it settles or with its messages.' },
  { name: 'cancel_agent_task', params: 'taskId, agent?, target?, site?', summary: 'Cancel a running task.' },
  { name: 'forget_agent_conversation', params: 'contextId? | finished?, agent?, site?', summary: 'Remove saved conversations from the list (the agent keeps its tasks).' },
];

const ENV: ReadonlyArray<[string, string]> = [
  ['PTC_PROFILES', 'profile file (default: <config dir>/integrations.json, or agents.json from before; missing = Rovo only)'],
  ['PTC_CREDENTIALS_DIR', 'saved sign-ins (default: <config dir>/credentials)'],
  ['PTC_USER_SITES', 'sites added by the user (default: <config dir>/user-sites.json)'],
  ['PTC_ENABLED', 'false loads no integrations (default: true)'],
  ['PTC_ENV', 'the profile environment to load, or all for every agent (default: default, else every agent)'],
  ['PTC_CALLBACK_PORT', 'OAuth loopback port (default: 33418)'],
  ['PTC_ASK_TIMEOUT_MS', 'how long ask_agent waits (default: 180000)'],
  ['PTC_REQUEST_TIMEOUT_MS', 'per HTTP request (default: 120000)'],
  ['PTC_LOGIN_TIMEOUT_MS', 'browser sign-in (default: 300000)'],
  ['PTC_CARD_TTL_MS', 'how long an agent card is reused (default: 3600000)'],
  ['PTC_SESSIONS_FILE', 'saved conversations (default: <credentials dir>/_sessions.json)'],
  ['PTC_SESSION_TITLES', 'save the first 80 characters of each conversation as its title; 0 turns it off (default: on)'],
  ['PTC_LOG_PAYLOADS', 'log every request sent to an agent, without credentials, to stderr (default: off, or on with "logPayloads": true in the profile file)'],
  ['PTC_LOCAL_SERVERS', 'on Windows, 1 allows local servers from the profile file (default: off)'],
  ['PTC_SECRET_*', 'secrets named by profiles (clientSecretEnv, valueEnv)'],
  ['XDG_CONFIG_HOME', 'base of the config dir (default: ~/.config)'],
  ['A2A_BRIDGE_*', 'the names before the rename; each is read when its PTC_ variable is not set'],
];

const table = (rows: ReadonlyArray<[string, string]>, indent = '  '): string => {
  const width = Math.max(...rows.map(([left]) => left.length));
  return rows.map(([left, right]) => `${indent}${left.padEnd(width)}  ${right}`).join('\n');
};

/** The help page; `config` adds the paths actually in use. */
export function helpText(config?: Config): string {
  const commands: Array<[string, string]> = [
    ['[serve]', 'run the MCP server on stdio (what MCP clients start)'],
    ['init', 'write a starter profile file (the Rovo agent and the terminal clients list); never overwrites one'],
    ['integrations [list]', 'list the configured integrations (A2A agents, MCP servers, local servers), their sites, the environments, and the command line of each local server per environment; agents is the same command'],
    ['integrations add <name> [--description <text>] [--var NAME=value]... [--secret-var NAME=PTC_SECRET_...]... [--cwd <folder>] [--replace] [--yes] -- <command> [args...]', 'add a local MCP server to the profile file (shown, then written after you confirm; the old file is kept as .bak)'],
    ['instances add <integration> (<name> | --environment <env>) [--var ...] [--secret-var ...] [--cwd <folder>] [--no-inherit-args] [--replace] [--yes] [-- args...]', "add a named instance of a local server, or an environment's own"],
    ['login [integration] [--site <host>]', 'sign in ahead of time; --site adds or renews a site'],
    ['logout [integration] [--site <host>]', 'forget saved sign-ins (all of the integration\'s sites without --site)'],
    ['sites add <integration> <label> --url <url> [--description <text>] [--alias <a>]... [--tag <t>]...', 'add a named site to a plain MCP integration (saved in the user sites file)'],
    ['sites remove <integration> <label>', 'remove a site added with sites add or add_site, and its sign-in'],
    ['claude-connectors hide | show | status', "hide your claude.ai account's connectors from new Claude Code sessions and enable the Pro-Tool-Call plugin, or the reverse (edits Claude Code's settings.json)"],
    ['help, --help, -h', 'show this help'],
    ['--version, -v', 'print the version'],
  ];
  const files: Array<[string, string]> = config
    ? [
        ['profiles', config.profilesFile],
        ['credentials', config.credentialsDir],
        ['user sites', config.userSitesFile],
      ]
    : [];
  return [
    `${DISPLAY_NAME} ${VERSION}: ${DESCRIPTION}`,
    '',
    `Usage: ${CLI_NAME} <command> [options]`,
    '',
    'Commands:',
    table(commands.map(([c, d]) => [c, d])),
    '',
    '[agent] defaults to the default agent (Rovo without a profile file). <host> is a site such as abc.atlassian.net.',
    '',
    'MCP tools (used from an MCP client such as Claude):',
    TOOLS.map((t) => `  ${t.name}(${t.params})\n      ${t.summary}`).join('\n'),
    ...(files.length ? ['', 'Files:', table(files)] : []),
    '',
    'Environment:',
    table(ENV),
    '',
    `Documentation: ${REPOSITORY_URL}#readme`,
  ].join('\n');
}
