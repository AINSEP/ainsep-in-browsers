import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import test from 'node:test';
import { inflate } from '../../../src/webext/inflate.js';

const text = Array.from({ length: 5000 }, (_, index) => `${index * 7919} `).join('');
const packed = new Uint8Array(deflateSync(text));

test('packed data comes back in pieces, and the caller can stop early', async () => {
  const pieces = [];
  for await (const piece of inflate(packed)) pieces.push(piece);
  assert.equal(Buffer.concat(pieces).toString(), text);
  for await (const piece of inflate(packed)) {
    assert.ok(piece.length < text.length);
    break;
  }
});

test('damaged data throws after the part before the damage', async () => {
  const pieces = [];
  await assert.rejects(async () => {
    for await (const piece of inflate(packed.slice(0, -100))) pieces.push(piece);
  });
  const start = Buffer.concat(pieces).toString();
  assert.ok(start && text.startsWith(start));
});
