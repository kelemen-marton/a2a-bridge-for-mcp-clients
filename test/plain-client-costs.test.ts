/**
 * The site client's own costs: output schemas of a site's tools are compiled when a result is checked,
 * not each time the site lists its tools; event streams are bounded per event without a byte-by-byte loop.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bounded, lazyValidator } from '../src/plain-client.ts';

describe('plain MCP mode: output schema validators', () => {
  it('compiles nothing while a list is taken in', () => {
    // A schema Ajv can't compile would throw at once if it were compiled when listed.
    const validate = lazyValidator.getValidator({ type: 'no-such-type' } as never);
    assert.throws(() => validate({}));
  });

  it('validates results, sharing one compiled validator between equal schemas', () => {
    const schema = () => ({ type: 'object', properties: { n: { type: 'number' } }, required: ['n'] }) as const;
    const first = lazyValidator.getValidator(schema());
    const second = lazyValidator.getValidator(schema());
    assert.equal(first({ n: 1 }).valid, true);
    const bad = second({ n: 'x' });
    assert.equal(bad.valid, false);
    assert.match(bad.errorMessage ?? '', /number/);
  });
});

describe('plain MCP mode: bounded event streams', () => {
  const read = async (chunks: string[], maxEventBytes: number) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    });
    let text = '';
    for await (const chunk of bounded(body, { maxBytes: 1_000_000, maxEventBytes }, 'the site')) text += new TextDecoder().decode(chunk);
    return text;
  };

  it('lets events through that stay within the limit, with blank lines split across chunks', async () => {
    const event = `data: ${'x'.repeat(30)}`;
    const chunks = [`${event}\r`, '\n\r', `\n${event}\n`, `\n${event.slice(0, 10)}`, `${event.slice(10)}\r\n\r\n`];
    assert.equal(await read(chunks, 40), chunks.join(''));
  });

  it('fails on an event over the limit, also when it comes in pieces or over several lines', async () => {
    await assert.rejects(read([`data: ${'x'.repeat(50)}\n\n`], 40), /An event from the site exceeded 40 bytes/);
    await assert.rejects(read(['data: ', 'x'.repeat(20), 'x'.repeat(20), '\n\n'], 40), /exceeded 40 bytes/);
    await assert.rejects(read([`data: ${'x'.repeat(20)}\ndata: ${'x'.repeat(20)}\n\n`], 40), /exceeded 40 bytes/);
  });
});
