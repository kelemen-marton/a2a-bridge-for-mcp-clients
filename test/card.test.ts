import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { normaliseVersion, oauthHints, selectEndpoint, type AgentCard } from '../src/card.ts';

/** Trimmed copy of https://a2a.atlassian.com/.well-known/agent.json as served on 2026-11-28. */
const ROVO_CARD: AgentCard = {
  name: 'Atlassian Rovo',
  url: 'https://a2a.atlassian.com/v1/rovo',
  version: '1.0.0',
  capabilities: {
    streaming: true,
    extensions: [
      {
        uri: 'https://cloud.google.com/marketplace/docs/partners/ai-agents/setup-dcr',
        params: { target_url: 'https://auth.atlassian.com/rIh7rYbkJiQdDle1kZAShJjyflKVUdtV/dcr/register' },
      },
    ],
  },
  additionalInterfaces: [{ transport: 'JSONRPC', url: 'https://a2a.atlassian.com/v1/rovo' }],
  preferredTransport: 'JSONRPC',
  protocolVersion: '0.3.0',
  securitySchemes: {
    oauth2: {
      type: 'oauth2',
      flows: {
        authorizationCode: {
          authorizationUrl: 'https://auth.atlassian.com/authorize',
          tokenUrl: 'https://auth.atlassian.com/oauth/token',
          refreshUrl: 'https://auth.atlassian.com/oauth/token',
          scopes: { 'read:me': '', offline_access: '', 'full_access:chat:rovo': '' },
        },
      },
    },
  },
};

describe('normaliseVersion', () => {
  it('maps version strings to the supported wire versions', () => {
    assert.equal(normaliseVersion('0.3.0'), '0.3');
    assert.equal(normaliseVersion('0.2.5'), '0.3');
    assert.equal(normaliseVersion('1.0'), '1.0');
    assert.equal(normaliseVersion('v1'), '1.0');
    assert.equal(normaliseVersion('1.1.0-rc'), '1.1');
    assert.equal(normaliseVersion('v1.2.0'), '1.1', 'later 1.x minors are spoken as the newest known one');
  });

  it('rejects unknown or missing versions', () => {
    assert.equal(normaliseVersion(undefined), undefined);
    assert.equal(normaliseVersion('2.0'), undefined);
    assert.equal(normaliseVersion('latest'), undefined);
  });
});

describe('selectEndpoint', () => {
  it('reads the live Rovo v0.3 card', () => {
    assert.deepEqual(selectEndpoint(ROVO_CARD), { url: 'https://a2a.atlassian.com/v1/rovo', version: '0.3' });
  });

  it('falls back to additionalInterfaces when the preferred transport is not JSON-RPC', () => {
    const card: AgentCard = {
      url: 'https://agent.example/grpc',
      preferredTransport: 'GRPC',
      protocolVersion: '0.3.0',
      additionalInterfaces: [
        { transport: 'GRPC', url: 'https://agent.example/grpc' },
        { transport: 'JSONRPC', url: 'https://agent.example/jsonrpc' },
      ],
    };
    assert.deepEqual(selectEndpoint(card), { url: 'https://agent.example/jsonrpc', version: '0.3' });
  });

  it('prefers the first JSON-RPC entry of a v1.0 card', () => {
    const card: AgentCard = {
      supportedInterfaces: [
        { url: 'https://agent.example/grpc', protocolBinding: 'GRPC', protocolVersion: '1.0' },
        { url: 'https://agent.example/v2', protocolBinding: 'JSONRPC', protocolVersion: '2.0' },
        { url: 'https://agent.example/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
        { url: 'https://agent.example/legacy', protocolBinding: 'JSONRPC', protocolVersion: '0.3' },
      ],
    };
    assert.deepEqual(selectEndpoint(card), { url: 'https://agent.example/a2a', version: '1.0' });
  });

  it('supports a v1.0 card that lists a v0.3 interface first', () => {
    const card: AgentCard = {
      supportedInterfaces: [{ url: 'https://agent.example/legacy', protocolBinding: 'jsonrpc', protocolVersion: '0.3' }],
    };
    assert.deepEqual(selectEndpoint(card), { url: 'https://agent.example/legacy', version: '0.3' });
  });

  it('throws when there is no JSON-RPC interface', () => {
    assert.throws(() => selectEndpoint({ url: 'https://x', preferredTransport: 'GRPC' }), /JSON-RPC/);
    assert.throws(() => selectEndpoint({ url: 'https://x', protocolVersion: '3.0' }), /Unsupported/);
  });
});

describe('oauthHints', () => {
  it('extracts endpoints, scopes and the DCR extension from the Rovo card', () => {
    assert.deepEqual(oauthHints(ROVO_CARD), {
      authorizationEndpoint: 'https://auth.atlassian.com/authorize',
      tokenEndpoint: 'https://auth.atlassian.com/oauth/token',
      registrationEndpoint: 'https://auth.atlassian.com/rIh7rYbkJiQdDle1kZAShJjyflKVUdtV/dcr/register',
      scopes: ['read:me', 'offline_access', 'full_access:chat:rovo'],
    });
  });

  it('understands the v1.0 proto-style security scheme', () => {
    const hints = oauthHints({
      securitySchemes: {
        oauth: {
          oauth2SecurityScheme: {
            flows: { authorizationCode: { authorizationUrl: 'https://as/authorize', tokenUrl: 'https://as/token', scopes: { a: '' } } },
          },
        },
      },
    });
    assert.equal(hints.authorizationEndpoint, 'https://as/authorize');
    assert.equal(hints.tokenEndpoint, 'https://as/token');
    assert.deepEqual(hints.scopes, ['a']);
    assert.equal(hints.registrationEndpoint, undefined);
  });

  it('returns empty hints for a card without OAuth', () => {
    assert.deepEqual(oauthHints({}), {
      authorizationEndpoint: undefined,
      tokenEndpoint: undefined,
      registrationEndpoint: undefined,
      scopes: [],
    });
  });
});
