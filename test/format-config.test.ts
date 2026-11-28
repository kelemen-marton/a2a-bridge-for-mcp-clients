import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { normaliseTask } from '../src/a2a.ts';
import { DEFAULT_CARD_URL, loadConfig } from '../src/config.ts';
import { formatAskResult, formatError, formatTask } from '../src/format.ts';
import { HttpError } from '../src/http.ts';

describe('formatTask', () => {
  it('returns the answer with a follow-up footer', () => {
    const task = normaliseTask({ id: 't1', contextId: 'c1', status: { state: 'completed' }, artifacts: [{ parts: [{ text: 'Hi' }] }] });
    assert.equal(formatTask(task), 'Hi\n\n---\ncontextId: c1\ntaskId: t1\nstate: completed');
  });

  it('explains input-required and timeouts', () => {
    const waiting = normaliseTask({ id: 't', status: { state: 'input-required', message: { parts: [{ text: 'Which project?' }] } } });
    assert.match(formatTask(waiting), /^_Rovo needs more input.*_\n\nWhich project\?/);
    const running = normaliseTask({ id: 't', status: { state: 'working' } });
    assert.match(formatTask(running, true), /still working.*get_rovo_task/);
  });

  it('formats a direct message', () => {
    assert.equal(
      formatAskResult({ kind: 'message', message: { role: 'agent', text: 'Yo', contextId: 'c' } }),
      'Yo\n\n---\ncontextId: c',
    );
  });
});

describe('formatError', () => {
  it('adds an admin hint to 403s', () => {
    assert.match(formatError(new HttpError('https://a2a', 403, 'forbidden')), /Agent2Agent connections/);
  });

  it('passes other errors through', () => {
    assert.equal(formatError(new Error('boom')), 'boom');
  });
});

describe('loadConfig', () => {
  it('has working defaults', () => {
    const config = loadConfig({ HOME: '/home/u', XDG_CONFIG_HOME: '/cfg' });
    assert.equal(config.cardUrl, DEFAULT_CARD_URL);
    assert.equal(config.callbackPort, 33418);
    assert.equal(config.scopes, undefined);
    assert.equal(config.storeFile, '/cfg/atlassian-rovo-a2a-bridge/auth.json');
  });

  it('reads overrides and validates numbers', () => {
    const config = loadConfig({ ROVO_A2A_CALLBACK_PORT: '8080', ROVO_A2A_SCOPES: 'a, b c', ROVO_A2A_AUTH_FILE: '/x.json' });
    assert.equal(config.callbackPort, 8080);
    assert.deepEqual(config.scopes, ['a', 'b', 'c']);
    assert.equal(config.storeFile, '/x.json');
    assert.throws(() => loadConfig({ ROVO_A2A_CALLBACK_PORT: '70000' }), /ROVO_A2A_CALLBACK_PORT/);
    assert.throws(() => loadConfig({ ROVO_A2A_ASK_TIMEOUT_MS: 'soon' }), /ROVO_A2A_ASK_TIMEOUT_MS/);
  });
});
