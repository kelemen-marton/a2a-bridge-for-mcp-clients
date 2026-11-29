#!/usr/bin/env node
/**
 * A stdio MCP server that lets MCP clients talk to A2A agents: Atlassian
 * Rovo out of the box, plus any agents defined in the profile file.
 *
 *   <command>                 run the MCP server (default)
 *   <command> agents          list the configured agents
 *   <command> login [agent]   sign in to an OAuth agent ahead of time
 *   <command> logout [agent]  forget an agent's stored credentials
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { connect } from './bridge.ts';
import { credentialsFile, loadConfig } from './config.ts';
import { formatError } from './format.ts';
import { log } from './log.ts';
import { APP_NAME, CLI_NAME, VERSION } from './meta.ts';
import { AGENT_NAME, loadProfiles, type AgentProfile, type Profiles } from './profiles.ts';
import { createServer, describeAgents } from './server.ts';
import { AuthStore } from './store.ts';

function pickProfile(profiles: Profiles, name: string | undefined): AgentProfile {
  const agent = name ?? profiles.defaultAgent;
  if (!AGENT_NAME.test(agent)) throw new Error(`Invalid agent name "${agent}"`);
  const profile = profiles.agents.get(agent);
  if (!profile) throw new Error(`Unknown agent "${agent}". Configured: ${[...profiles.agents.keys()].join(', ')}`);
  return profile;
}

async function main(argv: string[]): Promise<void> {
  const config = loadConfig();
  const profiles = await loadProfiles(config.profilesFile);
  const [command = 'serve', agentArg] = argv;

  switch (command) {
    case 'serve': {
      await createServer(config, profiles).connect(new StdioServerTransport());
      log(`${APP_NAME} ${VERSION} ready on stdio with agents: ${[...profiles.agents.keys()].join(', ')}`);
      return;
    }
    case 'agents': {
      log(`Profiles: ${config.profilesFile}\n${describeAgents(profiles)}`);
      return;
    }
    case 'login': {
      const profile = pickProfile(profiles, agentArg);
      const { oauth } = await connect(profile, config);
      if (!oauth) throw new Error(`Agent "${profile.name}" does not use OAuth; nothing to sign in to`);
      await oauth.login();
      log(`Credentials saved to ${credentialsFile(config, profile.name)}`);
      return;
    }
    case 'logout': {
      const profile = pickProfile(profiles, agentArg);
      const file = credentialsFile(config, profile.name);
      await new AuthStore(file).clear();
      log(`Removed ${file}`);
      return;
    }
    default:
      throw new Error(`Unknown command "${command}". Use serve, agents, login [agent] or logout [agent].`);
  }
}

main(process.argv.slice(2)).catch((err: unknown) => {
  log(formatError(err, { command: CLI_NAME }));
  process.exitCode = 1;
});
