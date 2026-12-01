import assert from 'node:assert/strict';
import test from 'node:test';
import { createGifEncoder } from '../lib/gif.js';

const trailer = 0x3b;

function readFrame(data, offset) {
  assert.deepEqual([...data.subarray(offset, offset + 4)], [33, 249, 4, 4]);
  const delay = data.readUInt16LE(offset + 4);
  assert.equal(data[offset + 8], 44);
  assert.equal(data[offset + 18], 8);
  let cursor = offset + 19;
  const blocks = [];
  while (data[cursor]) {
    const length = data[cursor++];
    blocks.push(data.subarray(cursor, cursor + length));
    cursor += length;
  }
  return { delay, next: cursor + 1, blocks };
}

test('GIF encodes the fixed palette, repeated LZW clears, and bounded timing', async () => {
  for (const [width, height] of [[0, 1], [1, 0], [261, 1], [1, 261], [1.5, 2], [1, 1.5]]) {
    assert.throws(() => createGifEncoder(width, height), /out of range/);
  }
  const encoder = createGifEncoder(241, 1);
  assert.equal(encoder.finish(), undefined);
  encoder.add(new Uint8Array(1));
  assert.equal(encoder.finish(), undefined);
  const red = new Uint8Array(241 * 4);
  for (let index = 0; index < red.length; index += 4) { red[index] = 255; red[index + 3] = 255; }
  encoder.add(red, 900);
  encoder.add(red, 0);
  const image = encoder.finish();
  assert.equal(image.type, 'image/gif');
  const data = Buffer.from(await image.arrayBuffer());
  assert.equal(data.toString('ascii', 0, 6), 'GIF89a');
  assert.equal(data.readUInt16LE(6), 241);
  assert.equal(data.readUInt16LE(8), 1);
  assert.deepEqual([...data.subarray(13 + 224 * 3, 13 + 224 * 3 + 3)], [255, 0, 0]);
  assert.equal(data.toString('ascii', 13 + 768 + 3, 13 + 768 + 14), 'NETSCAPE2.0');
  const first = readFrame(data, 13 + 768 + 19);
  assert.equal(first.delay, 500);
  assert.equal(first.blocks.length, 2);
  const codes = Buffer.concat(first.blocks);
  function code(index) {
    const bit = index * 9;
    const byte = Math.floor(bit / 8);
    return ((codes[byte] | (codes[byte + 1] << 8)) >> (bit % 8)) & 0x1ff;
  }
  assert.equal(code(0), 256);
  assert.equal(code(1), 224);
  assert.equal(code(241), 256);
  assert.equal(code(242), 224);
  assert.equal(code(243), 257);
  const second = readFrame(data, first.next);
  assert.equal(second.delay, 1);
  assert.equal(data[second.next], trailer);
});

test('GIF output stops at 120 frames', async () => {
  const encoder = createGifEncoder(1, 1);
  for (let index = 0; index < 120; index++) encoder.add(Uint8Array.of(0, 255, 0, 255));
  const atLimit = encoder.finish().size;
  encoder.add(Uint8Array.of(0, 0, 255, 255));
  assert.equal(encoder.finish().size, atLimit);
});
