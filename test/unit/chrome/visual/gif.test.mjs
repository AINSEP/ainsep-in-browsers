import assert from 'node:assert/strict';
import test from 'node:test';
import { createGifEncoder } from '../../../../src/chrome/visual/gif.js';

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

function readCode(codes, index) {
  const bit = index * 9;
  const byte = Math.floor(bit / 8);
  return ((codes[byte] | (codes[byte + 1] << 8)) >> (bit % 8)) & 0x1ff;
}

test('GIF encodes the fixed palette, repeated LZW clears, and bounded timing', async () => {
  for (const [width, height] of [[0, 1], [1, 0], [1281, 1], [1, 1281], [1.5, 2], [1, 1.5]]) {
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
  assert.equal(readCode(codes, 0), 256);
  assert.equal(readCode(codes, 1), 224);
  assert.equal(readCode(codes, 241), 256);
  assert.equal(readCode(codes, 242), 224);
  assert.equal(readCode(codes, 243), 257);
  const second = readFrame(data, first.next);
  assert.equal(second.delay, 1);
  assert.equal(data[second.next], trailer);
});

test('GIF output keeps every frame of a long clip', async () => {
  const encoder = createGifEncoder(1, 1);
  for (let index = 0; index < 120; index++) encoder.add(Uint8Array.of(0, 255, 0, 255));
  const earlier = encoder.finish().size;
  encoder.add(Uint8Array.of(0, 0, 255, 255));
  assert.ok(encoder.finish().size > earlier);
});

test('byte-aligned GIF data preserves color order across rows and ends at the trailer', async () => {
  const encoder = createGifEncoder(3, 2);
  encoder.add(Uint8Array.of(
    0, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255,
    255, 255, 255, 255, 255, 0, 0, 255, 96, 160, 128, 255,
  ));
  const data = Buffer.from(await encoder.finish().arrayBuffer());
  const { blocks, delay, next } = readFrame(data, 13 + 768 + 19);
  assert.equal(delay, 100);
  assert.deepEqual(blocks.map(({ length }) => length), [9]);
  const colors = [256, 0, 28, 3, 255, 224, 118, 257];
  assert.deepEqual(colors.map((_color, index) => readCode(blocks[0], index)), colors);
  assert.deepEqual([...data.subarray(next)], [trailer]);
});
