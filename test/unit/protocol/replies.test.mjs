import assert from 'node:assert/strict';
import test from 'node:test';
import { fitsMessage, fitToolReply, replySizeError } from '../../../src/protocol/replies.js';
import { maxMessageBytes } from '../../../src/protocol/tools.js';

test('compact replies preserve the longest fitting prefix and count omitted receipts', () => {
  // Each receipt uses a quarter of the wire budget before JSON metadata is added.
  const text = '🌲'.repeat(maxMessageBytes / 16);
  const entries = ['first', 'second', 'third', 'fourth', 'fifth'].map((step) => ({ step, text }));
  const result = { complete: true, entries, omittedEntries: 2 };
  const input = { id: 1, result };
  const original = structuredClone(input);
  const fitted = fitToolReply(input);
  assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= maxMessageBytes);
  assert.deepEqual(fitted, {
    id: 1,
    result: { complete: true, entries: original.result.entries.slice(0, 3), omittedEntries: 4 },
  });
  assert.deepEqual(input, original);
  assert.equal(
    fitted.result.entries.length + fitted.result.omittedEntries,
    entries.length + result.omittedEntries,
    'every receipt is either kept or counted as omitted',
  );
});

test('a single oversized receipt can be omitted and oversized summary metadata reports a transport error', () => {
  const text = 'x'.repeat(maxMessageBytes);
  assert.deepEqual(fitToolReply({ id: 1, result: { complete: true, entries: [{ text }] } }), {
    id: 1,
    result: { complete: true, entries: [], omittedEntries: 1 },
  });
  const error = 'The browser result exceeds the companion message size limit.';
  assert.equal(replySizeError, error);
  for (const result of [{ text }, { text, entries: [{ text }] }, undefined]) {
    assert.deepEqual(fitToolReply({ id: 2, result, error: text }), { id: 2, error });
  }
});

test('the message budget includes JSON quotes and counts bytes at the inclusive limit', () => {
  // An emoji takes four UTF-8 bytes and the JSON string adds two quote bytes.
  const boundary = `${'🌲'.repeat((maxMessageBytes - 4) / 4)}aa`;
  assert.equal(Buffer.byteLength(JSON.stringify(boundary)), maxMessageBytes);
  assert.equal(fitsMessage(boundary), true);
  assert.equal(fitsMessage(`${boundary}a`), false);
});

test('reply fitting budgets for transport framing while preserving the original envelope', () => {
  const first = { step: 'first' };
  const second = { step: 'second', text: 'x'.repeat(maxMessageBytes / 2) };
  const reply = { id: 'call', result: { complete: false, entries: [first, second] } };
  const wrap = (message) => ({ message, framing: 'x'.repeat(maxMessageBytes / 2) });
  assert.equal(fitToolReply(reply), reply);
  assert.ok(Buffer.byteLength(JSON.stringify(wrap(reply))) > maxMessageBytes);
  const fitted = fitToolReply(reply, wrap);
  assert.deepEqual(fitted, { id: 'call', result: { complete: false, entries: [first], omittedEntries: 1 } });
  assert.ok(Buffer.byteLength(JSON.stringify(wrap(fitted))) <= maxMessageBytes);
});

test('page replies resume after delivered records and explicitly skip a single oversized record', () => {
  const huge = { value: 'x'.repeat(maxMessageBytes) };
  const small = { value: 'visible' };
  const history = {
    id: 1,
    result: { action: 'search_history', offset: 8, entries: [small, huge, small], nextOffset: 11 },
  };
  assert.deepEqual(fitToolReply(history).result.entries, [small]);
  assert.equal(fitToolReply(history).result.nextOffset, 9);
  const storage = { id: 2, result: { area: 'indexedDB', action: 'list', offset: 9, entries: [huge, small] } };
  const fitted = fitToolReply(storage).result;
  assert.deepEqual(fitted.entries, []);
  assert.equal(fitted.cursor, '10');
  assert.equal(fitted.omittedEntries, 1);
  assert.match(fitted.omission, /exceeded/);
});

test('storage inventories continue across transport trimming and end after a final oversized record', () => {
  const huge = { name: 'x'.repeat(maxMessageBytes) };
  const small = { name: 'kept' };
  const result = { action: 'list', area: 'indexedDB', stores: [small, huge], offset: 6, cursor: '9' };
  const trimmed = fitToolReply({ result }).result;
  assert.deepEqual(trimmed.stores, [small]);
  assert.equal(trimmed.cursor, '7');
  const final = fitToolReply({ result: { action: 'search_bookmarks', entries: [huge], offset: 7 } }).result;
  assert.equal(final.nextOffset, undefined);
  assert.equal(final.omittedEntries, 1);
  assert.deepEqual(fitToolReply({ result: { action: 'search_bookmarks', summary: huge } }), { error: replySizeError });
  const largeSummary = { action: 'search_bookmarks', entries: [small], offset: 7, metadata: huge };
  assert.deepEqual(fitToolReply({ result: largeSummary }), { error: replySizeError });
});
