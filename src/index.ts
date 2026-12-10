#!/usr/bin/env node
/**
 * A stdio MCP server that lets MCP clients talk to A2A agents: Atlassian
 * Rovo out of the box, plus any agents defined in the profile file.
 *
 *   <command>                                run the MCP server (default)
 *   <command> init                           write a starter profile file (never overwrites one)
 *   <command> agents [list]                  list the configured agents
 *   <command> agents add <agent> ... -- <command> [args...]  add a local MCP server to the profile file
 *   <command> instances add <agent> ...      add an instance of a local server (named, or an environment's own)
 *   <command> login [agent] [--site <host>]  sign in to an OAuth agent ahead of time
 *   <command> logout [agent] [--site <host>] forget an agent's stored credentials (all its sites without --site)
 *   <command> sites add|remove <agent> <label> ...  add or remove a named site of a plain MCP agent
 *   <command> help | --help | -h             show the help page
 *   <command> --version | -v                 print the version
 */
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { addSavedSites, connect, type Bridge } from './bridge.ts';
import { claudeConnectorsCommand } from './claude-connectors.ts';
import { APP_DIR_NAME, configDir, credentialsFile, LEGACY_APP_DIR_NAME, loadConfig, withProfileSettings, type Config } from './config.ts';
import { formatError } from './format.ts';
import { signInPrompt } from './oauth.ts';
import { helpText } from './help.ts';
import { initProfiles } from './init.ts';
import { addInstance, addLocalIntegration, editProfileFile, parseLocalOptions } from './profile-edit.ts';
import { log } from './log.ts';
import { APP_NAME, CLI_NAME, VERSION } from './meta.ts';
import { activate, checkEnvironments, describeActivation, describeEnvironments, describeLocalServers } from './activation.ts';
import { INTEGRATION_NAME, findSite, loadProfiles, newUserSite, type Integration, type Profiles } from './profiles.ts';
import { deleteUserSite, mergeUserSites, saveUserSite } from './user-sites.ts';
import { createServer, describeIntegrations } from './server.ts';
import { describeSite, matchSite, missingSiteIdentity, normaliseSite, siteIdentityHook, type SiteIdentity } from './sites.ts';
import { AuthStore } from './store.ts';

/** `sites add <agent> <label> --url <url> [--description d] [--alias a]... [--tag t]...` and `sites remove <agent> <label>`. */
async function sitesCommand(config: Config, profiles: Profiles, args: string[]): Promise<void> {
  const [action, agent, label, ...options] = args;
  if ((action !== 'add' && action !== 'remove') || !agent || !label) {
    throw new Error('Usage: sites add <agent> <label> --url <url> [--description <text>] [--alias <a>]... [--tag <t>]...  |  sites remove <agent> <label>');
  }
  const profile = pickProfile(profiles, agent);
  if (action === 'remove') {
    if (options.length) throw new Error(`Unexpected argument "${options[0]}"`);
    const site = findSite(profile, label);
    const named = site ? profile.namedSites?.get(site) : undefined;
    if (!site || !named) throw new Error(`Integration "${profile.name}" has no site "${label}"`);
    if (!named.userAdded) throw new Error(`Site ${site} comes from the profile file (${config.profilesFile}); remove it there`);
    await deleteUserSite(config, profile.name, site);
    await new AuthStore(credentialsFile(config, profile.name, site)).clear();
    log(`Removed site ${site} of ${profile.name} and its saved sign-in`);
    return;
  }
  const input: { url?: string; description?: string; aliases: string[]; tags: string[] } = { aliases: [], tags: [] };
  for (let i = 0; i < options.length; i++) {
    const option = options[i]!;
    const value = options[++i];
    if (value === undefined) throw new Error(`${option} needs a value`);
    if (option === '--url') input.url = value;
    else if (option === '--description') input.description = value;
    else if (option === '--alias') input.aliases.push(value);
    else if (option === '--tag') input.tags.push(value);
    else throw new Error(`Unknown option ${option}`);
  }
  const site = newUserSite(profile, label, {
    ...(input.url ? { url: input.url } : {}),
    ...(input.description ? { description: input.description } : {}),
    ...(input.aliases.length ? { aliases: input.aliases } : {}),
    ...(input.tags.length ? { tags: input.tags } : {}),
  });
  await saveUserSite(config, profile.name, site);
  log(`Added site ${site.label} (${site.url}) to ${profile.name}, saved in ${config.userSitesFile}. Sign in with: ${CLI_NAME} login ${profile.name} --site ${site.label}`);
}

function pickProfile(profiles: Profiles, name: string | undefined): Integration {
  const agent = name ?? profiles.defaultAgent;
  if (!INTEGRATION_NAME.test(agent)) throw new Error(`Invalid agent name "${agent}"`);
  const profile = profiles.integrations.get(agent);
  if (!profile) throw new Error(`Unknown agent "${agent}". Configured: ${[...profiles.integrations.keys()].join(', ')}`);
  if (profile.local) throw new Error(`Integration "${agent}" is a local server (stdio): it has no sign-in or sites. Its instances are set in the profile file.`);
  return profile;
}

/** Splits `[agent] [--site <host>]` (or `--site=<host>`) arguments. */
function parseArgs(args: string[]): { agent?: string; site?: string } {
  const out: { agent?: string; site?: string } = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--site') out.site = args[++i];
    else if (arg.startsWith('--site=')) out.site = arg.slice('--site='.length);
    else if (arg.startsWith('-')) throw new Error(`Unknown option ${arg}`);
    else if (out.agent === undefined) out.agent = arg;
    else throw new Error(`Unexpected argument "${arg}"`);
  }
  if (out.site !== undefined && !out.site) throw new Error('--site needs a hostname');
  return out;
}

/**
 * The site a command targets. `--site` may name a new site (login adds it);
 * without it, an agent with several sites is ambiguous.
 */
function pickSite(profile: Integration, site: string | undefined, { allowNew = false } = {}): string | undefined {
  if (site) {
    const match = findSite(profile, site);
    if (match) return match;
    if (profile.namedSites) throw new Error(`Integration "${profile.name}" has no site "${site}". Its sites: ${profile.sites.join(', ')}`);
    const hook = siteIdentityHook(profile.siteIdentity);
    const host = normaliseSite(site, hook);
    if (!host) throw new Error(`"${site}" is not a site hostname`);
    if (allowNew) return host;
    throw new Error(`Integration "${profile.name}" has no site "${site}"${profile.sites.length ? `. Its sites: ${profile.sites.join(', ')}` : ''}`);
  }
  if (profile.sites.length <= 1) return profile.sites[0];
  throw new Error(`Integration "${profile.name}" has several sites; pass --site with one of: ${profile.sites.join(', ')}`);
}

/**
 * Without a configured site the sign-in only names a cloud id. On a terminal,
 * ask once which site was chosen, check it against the token, and remember it.
 */
async function askSiteHost(bridge: Bridge, identity: SiteIdentity): Promise<SiteIdentity> {
  const hook = siteIdentityHook(bridge.profile.siteIdentity);
  if (identity.host || !bridge.oauth || !hook || !process.stdin.isTTY) return identity;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const example = hook.expand('abc');
    const answer = (await rl.question(`Which ${hook.label} did you choose (e.g. ${example})? Press Enter to skip: `)).trim();
    if (!answer) return identity;
    const host = normaliseSite(answer, hook);
    if (!host) throw new Error(`"${answer}" is not a site hostname`);
    return await hook.confirm(bridge.oauth, host);
  } catch (err) {
    log(`Site not recorded: ${err instanceof Error ? err.message : String(err)}`);
    return identity;
  } finally {
    rl.close();
  }
}

/** `agents add` and `instances add`: a change to the profile file, shown and confirmed on the terminal. */
async function addLocalServer(file: string, kind: 'agents' | 'instances', args: string[]): Promise<void> {
  const { positional, options } = parseLocalOptions(args, kind);
  const [agent, name, extra] = positional;
  if (!agent || extra !== undefined || (kind === 'agents' && name !== undefined)) {
    throw new Error(kind === 'agents' ? 'Usage: integrations add <name> [options] -- <command> [args...]' : 'Usage: instances add <agent> (<name> | --environment <environment>) [options] [-- args...]');
  }
  if (!options.yes && !process.stdin.isTTY) throw new Error('Pass --yes to change the profile file without a terminal to confirm on');
  await editProfileFile(file, (raw) => (kind === 'agents' ? addLocalIntegration(raw, agent, options) : addInstance(raw, agent, name, options)), {
    yes: options.yes ?? false,
    show: (text) => log(text),
    confirm: async (question) => {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
      } finally {
        rl.close();
      }
    },
  });
}

async function main(argv: string[]): Promise<void> {
  const [first] = argv;
  // Help and version work even with a broken profile file or environment.
  if (first === 'help' || first === '--help' || first === '-h' || argv.includes('--help')) {
    let config;
    try {
      config = loadConfig();
    } catch {
      config = undefined;
    }
    process.stdout.write(`${helpText(config)}\n`);
    return;
  }
  if (first === '--version' || first === '-v') {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  let config = loadConfig();
  // Before the profiles are read: init writes the file they come from.
  if (first === 'init') {
    await initProfiles(config.profilesFile);
    log(`Wrote ${config.profilesFile}: the Rovo agent and the terminal clients that show no MCP Apps views. Edit it to add integrations; see the README.`);
    return;
  }
  // Claude Code's settings, not the profiles: works with a broken profile file too.
  if (first === 'claude-connectors') {
    log(await claudeConnectorsCommand(argv.slice(1)));
    return;
  }
  // Before the profiles are read: these change the file they come from.
  if ((first === 'integrations' || first === 'agents' || first === 'instances') && argv[1] === 'add') {
    await addLocalServer(config.profilesFile, first === 'instances' ? 'instances' : 'agents', argv.slice(2));
    return;
  }
  const profiles = await loadProfiles(config.profilesFile);
  const loggingFromEnv = config.logPayloads;
  config = withProfileSettings(config, profiles);
  if (config.logPayloads) {
    log(`Request logging is on (${loggingFromEnv ? 'PTC_LOG_PAYLOADS' : `"logPayloads" in ${config.profilesFile}`}): every message sent to an agent is written to this log.`);
  }
  checkEnvironments(profiles, config.profilesFile);
  if (profiles.localServersSkipped) log(`Note: ${profiles.localServersSkipped}.`);
  for (const note of await mergeUserSites(config, profiles)) log(note);
  await addSavedSites(config, profiles);
  for (const message of missingSiteIdentity(profiles.integrations.values())) log(message);
  const [given = 'serve', ...rest] = argv;
  // `agents` is the command's name from before the rename.
  const command = given === 'integrations' ? 'agents' : given;
  const { agent: agentArg, site: siteArg } = command === 'serve' || command === 'agents' || command === 'sites' ? {} : parseArgs(rest);

  switch (command) {
    case 'serve': {
      // Only the server is narrowed to this environment; the CLI commands see every agent.
      const activation = activate(profiles);
      for (const warning of activation.warnings) log(`Environment ${activation.environment}: ${warning}`);
      if (activation.disabled) log(`No agents are loaded: ${activation.disabled}`);
      const dir = configDir();
      if (dir.endsWith(LEGACY_APP_DIR_NAME)) {
        log(`Using the config folder from before the rename, ${dir}; rename it to ${APP_DIR_NAME} (in the same parent folder) when convenient.`);
      }
      if (!existsSync(config.profilesFile)) log(`No profile file at ${config.profilesFile}, so only the built-in Rovo agent is loaded; "${CLI_NAME} init" writes a starter file to edit.`);
      const activationNote = describeActivation(activation, profiles);
      const served = activation.profiles;
      const server = createServer(config, served, activationNote ? { activationNote } : {});
      await server.connect(new StdioServerTransport());
      // The SDK's transport doesn't notice the client going away: closing the server ends the agents'
      // connections and stops the local servers, after which nothing keeps the process running.
      process.stdin.once('end', () => void server.close().catch(() => undefined));
      const loaded = [...served.integrations.keys()];
      log(
        `${APP_NAME} ${VERSION} ready on stdio with agents: ${loaded.join(', ') || 'none'}` +
          (activation.environment ? ` (environment ${activation.environment})` : ''),
      );
      return;
    }
    case 'agents': {
      if (rest.length && rest[0] !== 'list') throw new Error('Usage: agents [list]  |  agents add <agent> ... -- <command> [args...]');
      const local = describeLocalServers(profiles);
      const environments = describeEnvironments(profiles);
      const remote: Profiles = { ...profiles, integrations: new Map([...profiles.integrations].filter(([, p]) => !p.local)) };
      log(`Profiles: ${config.profilesFile}\n${describeIntegrations(remote)}${local ? `\n${local}` : ''}${environments ? `\n${environments}` : ''}`);
      return;
    }
    case 'login': {
      // An https callback (paste mode) asks for the address the browser was sent to.
      if (process.stdin.isTTY) {
        signInPrompt.paste = async (question, signal) => {
          const rl = createInterface({ input: process.stdin, output: process.stderr });
          try {
            return await rl.question(question, { signal });
          } finally {
            rl.close();
          }
        };
      }
      const profile = pickProfile(profiles, agentArg);
      const site = pickSite(profile, siteArg, { allowNew: true });
      // A new site is added by signing in to it; the token check below keeps it honest.
      if (site && !profile.sites.includes(site)) profile.sites.push(site);
      const bridge = await connect(profile, config, undefined, undefined, site);
      const { oauth } = bridge;
      if (!oauth) throw new Error(`Integration "${profile.name}" does not use OAuth; nothing to sign in to`);
      // With a site identity hook, check the site exists before sending the user to the browser.
      const hook = siteIdentityHook(profile.siteIdentity);
      if (site && hook?.acceptsIssuer(oauth.as.issuer)) await hook.lookup(site);
      if (site && (await oauth.hasTokens())) {
        const existing = await bridge.identify().catch(() => undefined);
        if (existing) {
          log(
            `Already signed in to ${profile.name} on ${describeSite(existing)}. ` +
              `To sign in again, run \`${CLI_NAME} logout ${profile.name} --site ${site}\` first.`,
          );
          return;
        }
      }
      await oauth.login();
      let identity: SiteIdentity | undefined;
      try {
        identity = await bridge.identify();
      } catch (err) {
        // Keep no sign-in that failed the site check: it would count as a site.
        await oauth.forgetTokens();
        throw err;
      }
      log(`Credentials saved to ${credentialsFile(config, profile.name, site)}`);
      if (identity) identity = await askSiteHost(bridge, identity);
      if (identity) {
        log(`Signed in to ${profile.name} on ${describeSite(identity)}${identity.orgId ? ` (organization ${identity.orgId})` : ''}.`);
      }
      return;
    }
    case 'logout': {
      const profile = pickProfile(profiles, agentArg);
      // Without --site, forget every sign-in of the agent.
      const sites = siteArg ? [pickSite(profile, siteArg)] : [undefined, ...profile.sites];
      for (const site of sites) {
        const file = credentialsFile(config, profile.name, site);
        await new AuthStore(file).clear();
        log(`Removed ${file}`);
      }
      return;
    }
    case 'sites': {
      await sitesCommand(config, profiles, rest);
      return;
    }
    default:
      throw new Error(`Unknown command "${command}". Run \`${CLI_NAME} help\` for the commands.`);
  }
}

main(process.argv.slice(2)).catch((err: unknown) => {
  log(formatError(err, { command: CLI_NAME }));
  process.exitCode = 1;
});
