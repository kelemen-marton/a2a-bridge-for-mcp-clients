import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { currentTrace, inTrace, newTrace, parseTraceparent, traceparent } from '../src/trace.ts';

describe('trace context', () => {
  it('parses valid version-00 traceparents only', () => {
    assert.deepEqual(parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'), {
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      flags: '01',
    });
    for (const bad of [
      undefined,
      42,
      '01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      '00-00000000000000000000000000000000-00f067aa0ba902b7-01',
      '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01',
      '00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01',
      '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01\r\nx: y',
    ]) {
      assert.equal(parseTraceparent(bad), undefined, String(bad));
    }
  });

  it('makes a new span id per request within one trace', () => {
    const trace = newTrace();
    const [a, b] = [traceparent(trace), traceparent(trace)];
    assert.match(a, new RegExp(`^00-${trace.traceId}-[0-9a-f]{16}-01$`));
    assert.notEqual(a, b);
  });

  it('keeps the trace across awaits inside a tool call', async () => {
    const seen = await inTrace({ traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' }, async () => {
      await new Promise((r) => setTimeout(r, 1));
      return currentTrace()?.traceId;
    });
    assert.equal(seen, '4bf92f3577b34da6a3ce929d0e0e4736');
    assert.equal(currentTrace(), undefined);
    assert.match(inTrace(undefined, () => currentTrace()!.traceId), /^[0-9a-f]{32}$/);
  });
});
