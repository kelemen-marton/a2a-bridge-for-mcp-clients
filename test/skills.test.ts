import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentCard, Endpoint } from '../src/card.ts';
import { describeSkills, MAX_SCHEMA_CHARS, MEDIA_TYPE_SCHEMAS, mediaTypeMatches, planSkill, skillCatalog } from '../src/skills.ts';

const RFQ = 'application/vnd.example.wine-rfq.v1+json';
const QUOTE = 'application/vnd.example.wine-quote.v1+json';
const rfqSchema = { type: 'object', required: ['cases'], properties: { cases: { type: 'integer' } } };

/** The extension spec's example card, plus a plain skill. */
const card: AgentCard = {
  capabilities: {
    extensions: [
      {
        uri: MEDIA_TYPE_SCHEMAS,
        params: {
          schemas: [
            { mediaType: RFQ, schema: rfqSchema },
            { mediaType: QUOTE, url: 'https://supplier.example/quote.schema.json', digest: 'sha256-abc=' },
          ],
          skills: [{ skillId: 'wine-quote', canonicalInputMode: RFQ, canonicalOutputMode: QUOTE }],
        },
      },
    ],
  },
  skills: [
    { id: 'wine-quote', name: 'Wine quote', description: 'Quote a price.', tags: ['wine'], inputModes: ['text/plain', RFQ], outputModes: ['text/plain', QUOTE] },
    { id: 'chat', name: 'Chat' },
  ],
};
const v1: Endpoint = { url: 'https://a.example/a2a', version: '1.0' };
const v03: Endpoint = { url: 'https://a.example/a2a', version: '0.3' };

describe('mediaTypeMatches', () => {
  it('compares type/subtype case-insensitively and requires the declared parameters', () => {
    assert.ok(mediaTypeMatches(RFQ, RFQ.toUpperCase()));
    assert.ok(mediaTypeMatches('application/x+json', 'application/x+json; charset=utf-8'));
    assert.ok(mediaTypeMatches('application/x+json; v=2', 'application/x+json;v="2"'));
    assert.ok(!mediaTypeMatches('application/x+json; v=2', 'application/x+json'));
    assert.ok(!mediaTypeMatches('application/x+json', 'application/y+json'));
    assert.ok(!mediaTypeMatches('not a type', 'not a type'));
  });
});

describe('skillCatalog', () => {
  it('joins card skills with their canonical modes and schemas', () => {
    const [quote, chat] = skillCatalog(card);
    assert.equal(quote!.id, 'wine-quote');
    assert.deepEqual(quote!.input, { mediaType: RFQ, schema: rfqSchema });
    assert.deepEqual(quote!.output, { mediaType: QUOTE, url: 'https://supplier.example/quote.schema.json', digest: 'sha256-abc=' });
    assert.equal(chat!.input, undefined);
  });

  it('ignores entries that break the extension rules', () => {
    const broken = (schemas: unknown[], skills: unknown[], cardSkills = card.skills): AgentCard => ({
      capabilities: { extensions: [{ uri: MEDIA_TYPE_SCHEMAS, params: { schemas, skills } }] },
      skills: cardSkills,
    });
    const entry = { skillId: 'wine-quote', canonicalInputMode: RFQ };
    const cases: Array<[string, AgentCard]> = [
      ['both schema and url', broken([{ mediaType: RFQ, schema: {}, url: 'https://x.example/s' }], [entry])],
      ['neither schema nor url', broken([{ mediaType: RFQ }], [entry])],
      ['an http schema url', broken([{ mediaType: RFQ, url: 'http://x.example/s' }], [entry])],
      ['a wildcard media type', broken([{ mediaType: 'application/*', schema: {} }], [{ skillId: 'wine-quote', canonicalInputMode: 'application/*' }])],
      ['a mode missing from inputModes', broken([{ mediaType: RFQ, schema: {} }], [entry], [{ id: 'wine-quote', inputModes: ['text/plain'] }])],
      ['a mode without a schema', broken([], [entry])],
    ];
    for (const [label, c] of cases) assert.equal(skillCatalog(c)[0]!.input, undefined, label);
  });

  it('gives a canonical input mode to one skill only', () => {
    const twice: AgentCard = {
      capabilities: {
        extensions: [
          {
            uri: MEDIA_TYPE_SCHEMAS,
            params: { schemas: [{ mediaType: RFQ, schema: {} }], skills: [{ skillId: 'a', canonicalInputMode: RFQ }, { skillId: 'b', canonicalInputMode: RFQ }] },
          },
        ],
      },
      skills: [{ id: 'a', inputModes: [RFQ] }, { id: 'b', inputModes: [RFQ] }],
    };
    assert.deepEqual(skillCatalog(twice).map((s) => Boolean(s.input)), [true, false]);
  });
});

describe('planSkill', () => {
  it('sends typed input in the canonical mode, activating the extension and asking for the typed output', () => {
    const plan = planSkill({ skill: 'wine-quote', input: { cases: 3 } }, { card, endpoint: v1, text: 'Quote this' });
    assert.equal(plan.mode, 'typed');
    assert.equal(plan.text, 'Quote this');
    assert.deepEqual(plan.data, { mediaType: RFQ, value: { cases: 3 } });
    assert.deepEqual(plan.extensions, [MEDIA_TYPE_SCHEMAS]);
    assert.deepEqual(plan.acceptedOutputModes, [QUOTE]);
  });

  it('finds a skill by name too', () => {
    assert.equal(planSkill({ skill: 'wine QUOTE', input: {} }, { card, endpoint: v1, text: 'x' }).skill, 'wine-quote');
  });

  it('falls back to a text instruction over v0.3, carrying the input as JSON', () => {
    const plan = planSkill({ skill: 'wine-quote', input: { cases: 3 } }, { card, endpoint: v03, text: 'Quote this' });
    assert.equal(plan.mode, 'instruction');
    assert.equal(plan.text, `Use your "Wine quote" skill (id wine-quote).\n\nQuote this\n\nInput (${RFQ}):\n\`\`\`json\n{\n  "cases": 3\n}\n\`\`\``);
    assert.match(plan.notes[0]!, /needs A2A v1.0/);
  });

  it('names skills without structured input in the text', () => {
    const plan = planSkill({ skill: 'chat' }, { card, endpoint: v1, text: 'hello' });
    assert.equal(plan.text, 'Use your "Chat" skill (id chat).\n\nhello');
    assert.deepEqual(plan.extensions, []);
  });

  it('notes a structured skill called without input', () => {
    const plan = planSkill({ skill: 'wine-quote' }, { card, endpoint: v1, text: 'hi' });
    assert.equal(plan.mode, 'instruction');
    assert.match(plan.notes[0]!, /accepts structured input/);
  });

  it('rejects skills the card does not list, and passes any skill through without a card', () => {
    assert.throws(() => planSkill({ skill: 'nope' }, { card, endpoint: v1, text: 'x' }), /no skill "nope". Its skills: wine-quote, chat/);
    const plan = planSkill({ skill: 'anything' }, { card: {}, endpoint: v1, text: 'x' });
    assert.equal(plan.text, 'Use your "anything" skill.\n\nx');
  });

  it('sends input as text when the card does not declare the extension', () => {
    const plain = planSkill({ skill: 'wine-quote', input: {} }, { card: { skills: card.skills }, endpoint: v1, text: 'x' });
    assert.equal(plain.mode, 'instruction');
  });
});

describe('describeSkills', () => {
  it('lists skills with their schemas, referring to large inline ones', () => {
    const text = describeSkills(skillCatalog(card));
    assert.match(text, /^- wine-quote \(Wine quote\): Quote a price\.\n {2}tags: wine\n {2}structured input: application\/vnd\.example\.wine-rfq\.v1\+json\n {4}schema: \{"type":"object"/);
    assert.match(text, /structured output: .*quote.*\n {4}schema: https:\/\/supplier\.example\/quote\.schema\.json \(digest sha256-abc=\)/);
    assert.match(text, /\n- chat \(Chat\)$/);
    assert.equal(describeSkills([]), '(the agent card lists no skills)');

    const huge = { ...card, capabilities: { extensions: [{ uri: MEDIA_TYPE_SCHEMAS, params: { schemas: [{ mediaType: RFQ, schema: { description: 'x'.repeat(MAX_SCHEMA_CHARS) } }], skills: [{ skillId: 'wine-quote', canonicalInputMode: RFQ }] } }] } };
    assert.match(describeSkills(skillCatalog(huge)), /schema: inline, \d+ characters \(too large to show\)/);
  });
});
