/**
 * Saving a private JSON file: the rename over the old file is retried while Windows reports the target
 * busy (another handle has it open), and other errors are not retried.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { renameWhenFree } from '../src/store.ts';

const fail = (code: string) => Object.assign(new Error(code), { code });

describe('renameWhenFree', () => {
  it('retries while the target is busy, then renames', async () => {
    let calls = 0;
    const move = async () => {
      calls++;
      if (calls === 1) throw fail('EPERM');
      if (calls === 2) throw fail('EBUSY');
    };
    await renameWhenFree('a.tmp', 'a.json', { move, retries: 5, delayMs: 1 });
    assert.equal(calls, 3);
  });

  it('gives up after the retries, with the last error', async () => {
    let calls = 0;
    const move = async () => {
      calls++;
      throw fail('EACCES');
    };
    await assert.rejects(renameWhenFree('a.tmp', 'a.json', { move, retries: 2, delayMs: 1 }), { code: 'EACCES' });
    assert.equal(calls, 3);
  });

  it('does not retry other errors', async () => {
    let calls = 0;
    const move = async () => {
      calls++;
      throw fail('ENOENT');
    };
    await assert.rejects(renameWhenFree('a.tmp', 'a.json', { move, retries: 5, delayMs: 1 }), { code: 'ENOENT' });
    assert.equal(calls, 1);
  });
});
