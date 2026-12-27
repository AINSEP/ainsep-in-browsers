import assert from 'node:assert/strict';
import test from 'node:test';
import { createReader, readValue } from '../../../../src/core/pdf/syntax.js';

function readAll(source) {
  const reader = createReader(source);
  const values = [];
  for (let value = readValue(reader); value !== undefined; value = readValue(reader)) values.push(value);
  return values;
}

test('values of every type are read, and comments are skipped', () => {
  assert.deepEqual(readAll('12 -.5 +3. % comment\n/Name /A#20B 7 0 R 7 0 RG'), [
    12,
    -0.5,
    3,
    '/Name',
    '/A B',
    { ref: 7 },
    7,
    0,
    { op: 'RG' },
  ]);
  assert.deepEqual(readAll('<48 6> <> [1 [2]] << /Key [true] >>'), [
    { bytes: 'H`' },
    { bytes: '' },
    [1, [2]],
    new Map([['/Key', [{ op: 'true' }]]]),
  ]);
});

test('strings keep nested parentheses and undo escapes', () => {
  assert.deepEqual(readAll(String.raw`(a (b) \) \\ \n\t\q \101\60\5x)`), [{ bytes: 'a (b) ) \\ \n\tq A0\x05x' }]);
  assert.deepEqual(readAll('(one \\\r\nline\\\n of\\\r text)'), [{ bytes: 'one line of text' }]);
});

test('damaged syntax ends without an endless loop', () => {
  assert.deepEqual(readAll('>> ) }'), [{ op: '>>' }, { op: ')' }, { op: '}' }]);
  assert.deepEqual(readAll('[1 2'), [[1, 2]]);
  assert.deepEqual(readAll('(open'), [{ bytes: 'open' }]);
  assert.deepEqual(readAll('(open\\'), [{ bytes: 'open' }]);
});

test('brackets without end do not exhaust the stack', () => {
  let [value] = readAll('['.repeat(100_000));
  let depth = 0;
  for (; Array.isArray(value); [value] = value) depth++;
  assert.equal(depth, 500);
  assert.deepEqual(value, { op: '[' });
});
