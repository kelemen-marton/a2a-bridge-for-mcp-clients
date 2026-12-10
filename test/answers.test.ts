/**
 * The plain-mode tool limit: 256 by default, raised per agent when the user approves forwarding
 * every tool a server lists (asked once, answer kept), or set by the profile's forwardedTools.max;
 * kept with the user's other answers about the agent.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it, mock } from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { loadConfig, type Config } from '../src/config.ts';
import { DEFAULT_PLAIN_TOOLS, MAX_PLAIN_TOOLS, ForwardedMcpServer, planTools, toolCacheFile, toolLimitQuestion } from '../src/plain.ts';
import { parseProfiles, type Integration } from '../src/profiles.ts';
import { AgentAnswers } from '../src/answers.ts';
import { PrivateJsonFile } from '../src/store.ts';

let logged = '';
before(() => {
  mock.method(console, 'error', (...args: unknown[]) => {
    logged += `${args.join(' ')}\n`;
  });
});
after(() => mock.restoreAll());

const profile = (extra: Record<string, unknown> = {}): Integration =>
  parseProfiles({ agents: { big: { mcpTools: { url: 'https://mcp.example.com/mcp' }, mcpMode: 'plain', auth: { type: 'none' }, ...extra } } }).integrations.get('big')!;
const tools = (count: number): Tool[] =>
  Array.from({ length: count }, (_, i) => ({ name: `t${String(i).padStart(4, '0')}`, description: `Tool ${i}.\nSecond line.`, inputSchema: { type: 'object' } }));

describe('plain MCP mode: the tool limit', () => {
  let dir: string;
  let config: Config;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'a2a-limits-'));
    config = loadConfig({ A2A_BRIDGE_CREDENTIALS_DIR: dir, A2A_BRIDGE_USER_SITES: join(dir, 'user-sites.json') });
  });
  beforeEach(async () => {
    await rm(join(dir, '_answers.json'), { force: true });
    logged = '';
  });
  after(() => rm(dir, { recursive: true, force: true }));

  /** An agent whose cached list has `count` tools, started without listing; `answer` is the user's. */
  async function start(count: number, answer: boolean | undefined, p = profile()) {
    await new PrivateJsonFile(toolCacheFile(config, 'big', undefined)).save({ tools: tools(count) });
    const asked: string[] = [];
    const agent = new ForwardedMcpServer(p, {
      server: new McpServer({ name: 't', version: '0' }),
      config,
      getBridge: () => Promise.reject(new Error('no network in this test')),
      askForSite: () => Promise.reject(new Error('not asked')),
      errorResult: () => ({ content: [] }),
      confirm: async (message) => {
        asked.push(message);
        return answer;
      },
    });
    await agent.start({ listInBackground: false });
    await agent.limitQuestion;
    return { agent, asked };
  }

  it('accepts forwardedTools.max between 1 and the ceiling', () => {
    assert.equal(profile({ forwardedTools: { max: 300 } }).forwardedTools?.max, 300);
    assert.throws(() => profile({ forwardedTools: { max: 0 } }));
    assert.throws(() => profile({ forwardedTools: { max: MAX_PLAIN_TOOLS + 1 } }));
  });

  it('asks with every left-out tool on its own line, and what forwarding them costs', () => {
    const { dropped } = planTools(profile(), [{ tools: tools(260) }]);
    const question = toolLimitQuestion('big', 260, DEFAULT_PLAIN_TOOLS, dropped);
    assert.match(question, /^The MCP server of agent big lists 260 tools, more than the 256 Pro-Tool-Call forwards per agent, so 4 tools are left out:\n- t0256: Tool 256\. Second line\.\n- t0257/);
    assert.match(question, /Forward all 260 for big from now on\? Every forwarded tool’s name, description and input schema goes to the model/);
    assert.match(question, /forwardedTools\.max/);
    // Over the ceiling, the question offers the ceiling; a long list is cut with a count.
    const huge = planTools(profile(), [{ tools: tools(3000).slice(0, 2000) }], DEFAULT_PLAIN_TOOLS).dropped;
    const capped = toolLimitQuestion('big', 2000, DEFAULT_PLAIN_TOOLS, huge);
    assert.match(capped, /Forward the first 1024, the most Pro-Tool-Call forwards, for big/);
    assert.match(capped, /- … and \d+ more\n/);
    assert.ok(capped.length < 20_000);
  });

  it('forwards every tool once the user approves, and keeps the answer for the next start', async () => {
    const { agent, asked } = await start(280, true);
    assert.equal(asked.length, 1);
    assert.match(asked[0]!, /lists 280 tools, more than the 256 .* 24 tools are left out/);
    assert.equal(agent.exposedNames.length, 280);
    assert.equal(agent.toolLimit, 280);
    assert.deepEqual(JSON.parse(await readFile(join(dir, '_answers.json'), 'utf8')), { big: { approved: 280 } });
    assert.match(logged, /big: the user approved forwarding up to 280 tools/);

    const again = await start(280, true);
    assert.equal(again.asked.length, 0, 'not asked again');
    assert.equal(again.agent.exposedNames.length, 280);
  });

  it('keeps the answer about views when the user answers about the limit', async () => {
    await new AgentAnswers(config).set('big', { views: 'always', declined: 270 });
    const { agent } = await start(280, true);
    assert.equal(agent.appsSetting, 'always');
    assert.deepEqual(JSON.parse(await readFile(join(dir, '_answers.json'), 'utf8')), { big: { views: 'always', approved: 280 } });
  });

  it('keeps the limit when the user declines, and asks again only when the server lists more', async () => {
    const { agent, asked } = await start(280, false);
    assert.equal(asked.length, 1);
    assert.equal(agent.exposedNames.length, DEFAULT_PLAIN_TOOLS);
    assert.deepEqual(JSON.parse(await readFile(join(dir, '_answers.json'), 'utf8')), { big: { declined: 280 } });
    assert.equal((await start(280, true)).asked.length, 0);
    const more = await start(290, true);
    assert.equal(more.asked.length, 1);
    assert.equal(more.agent.exposedNames.length, 290);
  });

  it('never asks when the profile sets the limit', async () => {
    const { agent, asked } = await start(280, true, profile({ forwardedTools: { max: 270 } }));
    assert.equal(asked.length, 0);
    assert.equal(agent.exposedNames.length, 270);
  });

  it('keeps the default and says how to raise it when the client can’t ask', async () => {
    const { agent, asked } = await start(280, undefined);
    assert.equal(asked.length, 1);
    assert.equal(agent.exposedNames.length, DEFAULT_PLAIN_TOOLS);
    assert.match(logged, /big: the client can't be asked whether to forward all 280 tools; forwardedTools\.max in the profile raises the limit/);
    await assert.rejects(readFile(join(dir, '_answers.json'), 'utf8'), { code: 'ENOENT' });
  });

  it('approves at most the ceiling', async () => {
    const { agent } = await start(MAX_PLAIN_TOOLS + 3, true);
    assert.equal(agent.exposedNames.length, MAX_PLAIN_TOOLS);
    assert.equal(agent.toolLimit, MAX_PLAIN_TOOLS);
  });
});
