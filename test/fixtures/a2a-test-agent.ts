/**
 * A local A2A agent for integration tests, built on the A2A project's
 * official JavaScript SDK (v1.0 natively, v0.3 through its compat layer).
 * It picks a behaviour from a keyword in the user's message; see `execute`.
 */
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { AGENT_CARD_PATH, Role, TaskState } from '@a2a-js/sdk';
import type { AgentCard, Message, Part, Task } from '@a2a-js/sdk';
import { AgentEvent, DefaultRequestHandler, InMemoryTaskStore } from '@a2a-js/sdk/server';
import type { AgentExecutor, ExecutionEventBus, RequestContext } from '@a2a-js/sdk/server';
import { agentCardHandler, jsonRpcHandler, UserBuilder } from '@a2a-js/sdk/server/express';

export const TEST_API_KEY = 'test-key-123';
/** An extension the test agent's card declares, used for extension-based routing. */
export const ROUTING_EXTENSION = 'https://example.com/a2a/ext/routing/v1';
/** A tenant the test agent's card declares on an extra v1.0 interface. */
export const TEST_TENANT = 'billing';
/** The proposed Media Type Schemas extension (a2aproject/A2A#2396), declared by the card. */
export const MEDIA_TYPE_SCHEMAS = 'https://a2a-protocol.org/extensions/media-type-schemas/v1';
/** Canonical input and output modes of the `quote` skill. */
export const RFQ_TYPE = 'application/vnd.example.rfq.v1+json';
export const QUOTE_TYPE = 'application/vnd.example.quote.v1+json';

export interface TestAgent {
  baseUrl: string;
  /** Public agent card for the open endpoint. */
  cardUrl: string;
  /** Open JSON-RPC endpoint (v1.0 and v0.3). */
  openUrl: string;
  /** JSON-RPC endpoint requiring `X-Api-Key: TEST_API_KEY`. */
  keyedUrl: string;
  /** JSON-RPC endpoint requiring a bearer token from the `oauth` option's authorization server. */
  oauthUrl: string;
  /** `traceparent` headers of the JSON-RPC requests received, in order. */
  traceparents: string[];
  /** How often the public agent card was fetched. */
  cardFetches(): number;
  /** How often the OAuth endpoint's card (behind the token) was fetched. */
  oauthCardFetches(): number;
  close(): Promise<void>;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const now = (): string => new Date().toISOString();

const textPart = (text: string): Part => ({
  content: { $case: 'text', value: text },
  metadata: undefined,
  filename: '',
  mediaType: 'text/plain',
});

const agentMessage = (text: string, taskId: string, contextId: string): Message => ({
  role: Role.ROLE_AGENT,
  messageId: randomUUID(),
  parts: [textPart(text)],
  taskId,
  contextId,
  extensions: [],
  metadata: {},
  referenceTaskIds: [],
});

class TestExecutor implements AgentExecutor {
  readonly #slowMs: number;

  constructor(slowMs: number) {
    this.#slowMs = slowMs;
  }

  cancelTask = async (): Promise<void> => {};

  async execute(ctx: RequestContext, bus: ExecutionEventBus): Promise<void> {
    const { taskId, contextId } = ctx;
    const text = ctx.userMessage.parts
      .flatMap((p) => (p.content?.$case === 'text' ? [p.content.value] : []))
      .join(' ');
    const has = (keyword: string): boolean => text.toLowerCase().includes(keyword);
    const typed = ctx.userMessage.parts.find((p) => p.content?.$case === 'data');

    // A direct message instead of a task.
    if (has('message')) {
      bus.publish(AgentEvent.message(agentMessage('Direct message reply', '', contextId)));
      return;
    }

    const task: Task = ctx.task ?? {
      id: taskId,
      contextId,
      status: { state: TaskState.TASK_STATE_SUBMITTED, timestamp: now(), message: undefined },
      artifacts: [],
      history: [ctx.userMessage],
      metadata: {},
    };
    bus.publish(AgentEvent.task(task));

    const status = (state: TaskState, message?: string): void =>
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: { state, timestamp: now(), message: message ? agentMessage(message, taskId, contextId) : undefined },
          metadata: {},
        }),
      );
    const chunk = (artifactId: string, value: string, append: boolean, lastChunk: boolean): void =>
      bus.publish(
        AgentEvent.artifactUpdate({
          taskId,
          contextId,
          append,
          lastChunk,
          metadata: undefined,
          artifact: { artifactId, name: 'answer', description: '', parts: [textPart(value)], metadata: undefined, extensions: [] },
        }),
      );

    status(TaskState.TASK_STATE_WORKING);

    // Typed input in the `quote` skill's canonical mode: answer with a typed quote.
    if (typed?.content?.$case === 'data' && typed.mediaType === RFQ_TYPE) {
      const activated = (ctx.context.requestedExtensions ?? []).includes(MEDIA_TYPE_SCHEMAS);
      if (activated) ctx.context.addActivatedExtension(MEDIA_TYPE_SCHEMAS);
      const rfq = typed.content.value as { cases?: number };
      const quote = { quoteId: 'Q-1', cases: rfq.cases, activated, note: text };
      bus.publish(
        AgentEvent.artifactUpdate({
          taskId,
          contextId,
          append: false,
          lastChunk: true,
          metadata: undefined,
          artifact: {
            artifactId: randomUUID(),
            name: 'quote',
            description: '',
            parts: [{ content: { $case: 'data', value: quote }, metadata: undefined, filename: '', mediaType: QUOTE_TYPE }],
            metadata: undefined,
            extensions: [],
          },
        }),
      );
      status(TaskState.TASK_STATE_COMPLETED);
      return;
    }

    // Second turn of a task that asked for input.
    if (ctx.task?.status?.state === TaskState.TASK_STATE_INPUT_REQUIRED) {
      chunk(randomUUID(), `Thanks, noted: ${text}`, false, true);
      status(TaskState.TASK_STATE_COMPLETED);
      return;
    }

    const id = randomUUID();
    if (has('append')) {
      // Spec streaming: the first chunk sets the artifact, the rest append.
      const words = ['alpha', ' beta', ' gamma', ' delta'];
      for (const [i, w] of words.entries()) {
        chunk(id, w, i > 0, i === words.length - 1);
        await sleep(20);
      }
    } else if (has('snapshot')) {
      // Spec replace semantics: every chunk is the whole text so far.
      const versions = ['Hel', 'Hello', 'Hello wor', 'Hello world!'];
      for (const [i, v] of versions.entries()) {
        chunk(id, v, false, i === versions.length - 1);
        await sleep(20);
      }
    } else if (has('deltas')) {
      // Non-spec (Rovo-style): deltas with append: false while the artifact stays open.
      for (const w of ['one', ' two', ' three', ' four', ' five']) {
        chunk(id, w, false, false);
        await sleep(20);
      }
    } else if (has('ask')) {
      status(TaskState.TASK_STATE_INPUT_REQUIRED, 'Which project key should I use?');
      return;
    } else if (has('slow')) {
      await sleep(this.#slowMs);
      chunk(id, 'Finally done', false, true);
    } else if (has('fail')) {
      status(TaskState.TASK_STATE_FAILED, 'Simulated failure: backend unavailable');
      return;
    } else {
      // Report how the request was routed, as a router behind one endpoint would see it.
      const metadata = ctx.userMessage.metadata ?? {};
      const tags: string[] = [];
      if (ctx.request.tenant) tags.push(`tenant=${ctx.request.tenant}`);
      const requested = ctx.context.requestedExtensions ?? [];
      if (requested.includes(ROUTING_EXTENSION)) {
        ctx.context.addActivatedExtension(ROUTING_EXTENSION);
        tags.push(`ext.agentId=${String(metadata[`${ROUTING_EXTENSION}/agentId`])}`);
      }
      if (typeof metadata['agentId'] === 'string') tags.push(`agentId=${metadata['agentId']}`);
      chunk(id, `Echo: ${text}${tags.length ? ` [${tags.join(' ')}]` : ''}`, false, true);
    }
    status(TaskState.TASK_STATE_COMPLETED);
  }
}

/** Skills only the authenticated (extended) card of the OAuth endpoint lists. */
export const EXTENDED_SKILL = 'members-only';

function card(url: string, { extended = false } = {}): AgentCard {
  return {
    name: 'Bridge Test Agent',
    description: 'Local agent for testing the A2A bridge.',
    supportedInterfaces: [
      { url, protocolBinding: 'JSONRPC', tenant: '', protocolVersion: '1.0' },
      { url, protocolBinding: 'JSONRPC', tenant: '', protocolVersion: '0.3' },
      { url, protocolBinding: 'JSONRPC', tenant: TEST_TENANT, protocolVersion: '1.0' },
    ],
    provider: { organization: 'Test', url: 'https://example.com' },
    version: '1.0.0',
    capabilities: {
      streaming: true,
      pushNotifications: false,
      extensions: [
        { uri: ROUTING_EXTENSION, description: 'Routes to an agent behind this endpoint', required: false, params: {} },
        {
          uri: MEDIA_TYPE_SCHEMAS,
          description: 'Schemas for structured skill input',
          required: false,
          params: {
            schemas: [
              { mediaType: RFQ_TYPE, schema: { type: 'object', required: ['cases'], properties: { cases: { type: 'integer' } } } },
              { mediaType: QUOTE_TYPE, schema: { type: 'object', properties: { quoteId: { type: 'string' } } } },
            ],
            skills: [{ skillId: 'quote', canonicalInputMode: RFQ_TYPE, canonicalOutputMode: QUOTE_TYPE }],
          },
        },
      ],
      extendedAgentCard: extended,
    },
    securitySchemes: {},
    securityRequirements: [],
    defaultInputModes: ['text'],
    defaultOutputModes: ['text'],
    skills: [
      {
        id: 'quote',
        name: 'Price quote',
        description: 'Quotes a price for a number of cases.',
        tags: ['pricing'],
        examples: [],
        inputModes: ['text/plain', RFQ_TYPE],
        outputModes: ['text/plain', QUOTE_TYPE],
        securityRequirements: [],
      },
      { id: 'echo', name: 'Echo', description: 'Repeats the message.', tags: [], examples: [], inputModes: [], outputModes: [], securityRequirements: [] },
    ],
    documentationUrl: '',
    signatures: [],
  };
}

/** Starts the agent on a free loopback port. `slowMs` sets how long the "slow" scenario takes. */
/** An OAuth-protected endpoint (`/oauth`): RFC 9728 metadata naming `issuer`, and a token check. */
export interface TestAgentOAuth {
  issuer: string;
  isValid(token: string): boolean;
}

export async function startTestAgent({ slowMs = 1_500, oauth }: { slowMs?: number; oauth?: TestAgentOAuth } = {}): Promise<TestAgent> {
  const app = express();
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const traceparents: string[] = [];
  let cardFetches = 0;
  let oauthCardFetches = 0;
  app.use((req, _res, next) => {
    if (req.method === 'GET' && req.path === `/${AGENT_CARD_PATH}`) cardFetches++;
    const header = req.get('traceparent');
    if (req.method === 'POST' && header) traceparents.push(header);
    next();
  });

  if (oauth) {
    app.get('/.well-known/oauth-protected-resource/oauth', (_req, res) => {
      res.json({ resource: `${baseUrl}/oauth`, authorization_servers: [oauth.issuer], bearer_methods_supported: ['header'] });
    });
  }

  for (const path of ['/a2a', '/keyed', '/oauth']) {
    // The OAuth endpoint has no public card; signed-in callers get an extended one with an extra skill.
    const extended = path === '/oauth';
    const publicCard = card(`${baseUrl}${path}`, { extended });
    const extendedCard: AgentCard = {
      ...publicCard,
      name: 'Bridge Test Agent (members)',
      capabilities: { ...publicCard.capabilities!, streaming: false },
      skills: [
        ...publicCard.skills,
        { id: EXTENDED_SKILL, name: 'Members only', description: 'Listed only on the extended card.', tags: [], examples: [], inputModes: [], outputModes: [], securityRequirements: [] },
      ],
    };
    const handler = new DefaultRequestHandler(
      publicCard,
      new InMemoryTaskStore(),
      new TestExecutor(slowMs),
      undefined,
      undefined,
      undefined,
      extended ? async () => extendedCard : undefined,
    );
    const rpc = jsonRpcHandler({ requestHandler: handler, userBuilder: UserBuilder.noAuthentication, legacyCompat: { enabled: true } });
    if (path === '/a2a') app.use(`/${AGENT_CARD_PATH}`, agentCardHandler({ agentCardProvider: handler }));
    app.use(path, (req, res, next) => {
      if (path === '/keyed' && req.get('x-api-key') !== TEST_API_KEY) {
        res.status(401).json({ error: 'missing or wrong X-Api-Key' });
        return;
      }
      if (path === '/oauth') {
        const token = /^Bearer (.+)$/.exec(req.get('authorization') ?? '')?.[1];
        if (!oauth || !token || !oauth.isValid(token)) {
          res
            .status(401)
            .set('www-authenticate', `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/oauth"`)
            .json({ error: 'invalid_token' });
          return;
        }
        // Like a Forge apiRoute GET route: the card next to the endpoint, behind the same token.
        if (req.method === 'GET' && req.path === '/.well-known/agent-card.json') {
          oauthCardFetches++;
          res.json(publicCard);
          return;
        }
      }
      void rpc(req, res, next);
    });
  }

  return {
    baseUrl,
    cardUrl: `${baseUrl}/${AGENT_CARD_PATH}`,
    openUrl: `${baseUrl}/a2a`,
    keyedUrl: `${baseUrl}/keyed`,
    oauthUrl: `${baseUrl}/oauth`,
    traceparents,
    cardFetches: () => cardFetches,
    oauthCardFetches: () => oauthCardFetches,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
