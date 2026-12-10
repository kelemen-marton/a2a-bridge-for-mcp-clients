/**
 * The rename to Pro-Tool-Call: the new `PTC_` variables and config directory, with the names from before the
 * rename (`A2A_BRIDGE_*`, `a2a-bridge-for-mcp-clients`) still working, so an upgrade changes nothing for the user.
 */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { activate, describeActivation } from '../src/activation.ts';
import { configDir, loadConfig, setting } from '../src/config.ts';
import { parseProfiles, readSecret } from '../src/profiles.ts';

describe('rename: environment variables', () => {
  it('reads PTC_ first, then the A2A_BRIDGE_ name from before the rename', () => {
    assert.deepEqual(setting({ PTC_ENV: 'a', A2A_BRIDGE_ENV: 'b' }, 'ENV'), { value: 'a', variable: 'PTC_ENV' });
    assert.deepEqual(setting({ A2A_BRIDGE_ENV: 'b' }, 'ENV'), { value: 'b', variable: 'A2A_BRIDGE_ENV' });
    // An empty variable counts as unset, so an empty PTC_ name doesn't hide the old one.
    assert.deepEqual(setting({ PTC_ENV: '', A2A_BRIDGE_ENV: 'b' }, 'ENV'), { value: 'b', variable: 'A2A_BRIDGE_ENV' });
    assert.deepEqual(setting({}, 'ENV'), { value: undefined, variable: 'PTC_ENV' });
    // So does a Claude Desktop extension option the user left empty, if its placeholder arrives unfilled.
    assert.deepEqual(setting({ PTC_ENV: '${user_config.environment}', A2A_BRIDGE_ENV: 'b' }, 'ENV'), { value: 'b', variable: 'A2A_BRIDGE_ENV' });
    assert.deepEqual(setting({ PTC_ENV: 'x${user_config.environment}' }, 'ENV'), { value: 'x${user_config.environment}', variable: 'PTC_ENV' });
  });

  it('applies to every setting, and names the variable that was read in errors', () => {
    const config = loadConfig({ PTC_CALLBACK_PORT: '8080', A2A_BRIDGE_CALLBACK_PORT: '9090', PTC_PROFILES: '/p.json', A2A_BRIDGE_CREDENTIALS_DIR: '/creds', PTC_SESSION_TITLES: 'off' }, () => false);
    assert.equal(config.callbackPort, 8080);
    assert.equal(config.profilesFile, '/p.json');
    assert.equal(config.credentialsDir, '/creds');
    assert.equal(config.sessionTitles, false);
    assert.throws(() => loadConfig({ PTC_ASK_TIMEOUT_MS: 'soon' }, () => false), /^Error: PTC_ASK_TIMEOUT_MS must be a positive integer/);
    assert.throws(() => loadConfig({ A2A_BRIDGE_LOG_PAYLOADS: 'maybe' }, () => false), /^Error: A2A_BRIDGE_LOG_PAYLOADS must be/);
  });

  it('chooses the environment by either name and says which one in the instructions', () => {
    const all = parseProfiles({ agents: { rovo: { cardUrl: 'https://rovo.example.com/card.json', auth: { type: 'none' } } }, environments: { work: 'rovo' } });
    const now = activate(all, { PTC_ENV: 'work', A2A_BRIDGE_ENV: 'other' });
    assert.equal(now.environment, 'work');
    assert.match(describeActivation(now, all)!, /^Environment: work \(PTC_ENV\)\./);
    const before = activate(all, { A2A_BRIDGE_ENV: 'work' });
    assert.match(describeActivation(before, all)!, /^Environment: work \(A2A_BRIDGE_ENV\)\./);
    assert.match(describeActivation(activate(all, { PTC_ENABLED: 'false' }), all)!, /^Pro-Tool-Call loads no agents in this environment: PTC_ENABLED=false/m);
  });

  it('takes secrets from PTC_SECRET_* or A2A_BRIDGE_SECRET_* variables, and no others', () => {
    const profile = (valueEnv: string) => parseProfiles({ agents: { k: { cardUrl: 'https://k.example.com/card.json', auth: { type: 'header', name: 'X-Key', valueEnv } } } });
    assert.doesNotThrow(() => profile('PTC_SECRET_K'));
    assert.doesNotThrow(() => profile('A2A_BRIDGE_SECRET_K'));
    assert.throws(() => profile('AWS_SECRET_ACCESS_KEY'), /PTC_SECRET_\*/);
    assert.throws(() => profile('PTC_K'), /PTC_SECRET_\*/);
    assert.equal(readSecret('PTC_SECRET_K', { PTC_SECRET_K: 'new' }), 'new');
    assert.equal(readSecret('A2A_BRIDGE_SECRET_K', { A2A_BRIDGE_SECRET_K: 'old' }), 'old');
    assert.throws(() => readSecret('HOME', { HOME: '/home/u' }), /Secrets must come from PTC_SECRET_\*/);
  });
});

describe('rename: the config directory', () => {
  const base = join('/cfg');
  const now = join(base, 'pro-tool-call');
  const before = join(base, 'a2a-bridge-for-mcp-clients');

  it('is pro-tool-call, unless only the one from before the rename exists', () => {
    assert.equal(configDir({ XDG_CONFIG_HOME: base }, () => false), now);
    assert.equal(configDir({ XDG_CONFIG_HOME: base }, (p) => p === before), before);
    assert.equal(configDir({ XDG_CONFIG_HOME: base }, (p) => p === now || p === before), now);
    assert.equal(configDir({ XDG_CONFIG_HOME: base }, (p) => p === now), now);
  });

  it('keeps the profile file, saved sign-ins and added sites of an upgrade together', () => {
    const config = loadConfig({ XDG_CONFIG_HOME: base }, (p) => p === before || p === join(before, 'agents.json'));
    assert.equal(config.profilesFile, join(before, 'agents.json'));
    assert.equal(config.credentialsDir, join(before, 'credentials'));
    assert.equal(config.userSitesFile, join(before, 'user-sites.json'));
  });
});
