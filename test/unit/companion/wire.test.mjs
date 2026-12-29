import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { encodeMessage, readMessages } from '../../../src/companion/wire.mjs';
import { maxMessageBytes } from '../../../src/protocol/tools.js';

test('the bridge decodes fragmented native and newline frames and joined frames', () => {
  for (const native of [true, false]) {
    const stream = new PassThrough();
    const messages = [];
    readMessages(stream, { native, onMessage: (message) => messages.push(message), onError: assert.fail });
    const first = encodeMessage({ id: 1, fixture: '🌲' }, native);
    const second = encodeMessage({ id: 2 }, native);
    for (const byte of first.subarray(0, -1)) stream.write(Buffer.from([byte]));
    assert.deepEqual(messages, []);
    stream.write(Buffer.concat([first.subarray(-1), second.subarray(0, -1)]));
    assert.deepEqual(messages, [{ id: 1, fixture: '🌲' }]);
    stream.write(Buffer.concat([second.subarray(-1), encodeMessage({ id: 3 }, native)]));
    assert.deepEqual(messages, [{ id: 1, fixture: '🌲' }, { id: 2 }, { id: 3 }]);
    stream.end();
  }
});

test('the bridge rejects overlong, empty and invalid frames and stops consuming after protocol errors', () => {
  assert.throws(() => encodeMessage({ fixture: 'x'.repeat(maxMessageBytes) }), /exceeds the size limit/);
  for (const [native, data, expected] of [
    [true, Buffer.alloc(4), /Invalid Ainsep message length/],
    [false, Buffer.from('\n'), /Invalid Ainsep message length/],
    [false, Buffer.from('{invalid}\n'), /JSON|position/],
    [false, Buffer.alloc(maxMessageBytes + 5, 'x'), /exceeds the size limit/],
  ]) {
    const stream = new PassThrough();
    const errors = [];
    readMessages(stream, { native, onMessage: assert.fail, onError: (error) => errors.push(error) });
    stream.write(data);
    stream.end(encodeMessage({ id: 1 }, native));
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, expected);
  }
});

test('the native bridge uses the host byte order for both encoding and decoding', async (t) => {
  const opposite = os.endianness() === 'LE' ? 'BE' : 'LE';
  const endianness = t.mock.method(os, 'endianness', () => opposite);
  syncBuiltinESMExports();
  try {
    const wire = await import('../../../src/companion/wire.mjs?opposite-byte-order');
    const message = { id: 1 };
    const payload = Buffer.from(JSON.stringify(message));
    const header = opposite === 'BE' ? [0, 0, 0, payload.length] : [payload.length, 0, 0, 0];
    const frame = Buffer.concat([Buffer.from(header), payload]);
    assert.deepEqual(wire.encodeMessage(message, true), frame, 'the header stores the payload length in host order');

    const stream = new PassThrough();
    const messages = [];
    wire.readMessages(stream, {
      native: true,
      onMessage: (decoded) => messages.push(decoded),
      onError: (error) => assert.fail(error.message),
    });
    stream.end(frame);
    assert.deepEqual(messages, [message], 'the reader accepts an independently encoded header in host order');
  } finally {
    endianness.mock.restore();
    syncBuiltinESMExports();
  }
});

test('newline frames accept JSON null and reject an oversized complete frame', () => {
  const stream = new PassThrough();
  const messages = [];
  const errors = [];
  readMessages(stream, { onMessage: (message) => messages.push(message), onError: (error) => errors.push(error) });
  stream.write(encodeMessage(null));
  stream.end(Buffer.from(`"${'x'.repeat(maxMessageBytes)}"\n`));
  assert.deepEqual(messages, [null], 'JSON null is a nonempty frame');
  assert.deepEqual(
    errors.map(({ message }) => message),
    ['Invalid Ainsep message length.'],
    'a delimited frame above the limit is rejected before parsing',
  );
});

test('native framing rejects invalid UTF-8 instead of substituting characters', () => {
  const stream = new PassThrough();
  const messages = [];
  const errors = [];
  readMessages(stream, { native: true, onMessage: (message) => messages.push(message), onError: (error) => errors.push(error) });
  const frame = encodeMessage({ text: 'x' }, true);
  frame[frame.indexOf('x', frame.indexOf(':'))] = 0xff;
  stream.end(frame);
  assert.equal(errors.length, 1, 'the corrupt frame is reported as an error');
  assert.deepEqual(messages, [], 'the changed text does not reach the browser');
});

for (const native of [false, true]) {
  test(`${native ? 'native' : 'newline'} framing buffers a fragmented maximum-size message with linear copying`, (t) => {
    const text = 'x'.repeat(maxMessageBytes - 2);
    const frame = encodeMessage(text, native);
    const stream = new PassThrough();
    const messages = [];
    readMessages(stream, { native, onMessage: (message) => messages.push(message), onError: assert.fail });
    let copied = 0;
    const { concat } = Buffer;
    const { set, copyWithin } = Buffer.prototype;
    t.mock.method(Buffer, 'concat', (buffers, length) => {
      copied += buffers.reduce((total, buffer) => total + buffer.length, 0);
      return concat(buffers, length);
    });
    t.mock.method(Buffer.prototype, 'set', function (source, offset) {
      copied += source.length;
      return set.call(this, source, offset);
    });
    t.mock.method(Buffer.prototype, 'copyWithin', function (target, start, end) {
      copied += end - start;
      return copyWithin.call(this, target, start, end);
    });
    for (let start = 0; start < frame.length; start += 256) stream.write(frame.subarray(start, start + 256));
    stream.end();
    assert.deepEqual(messages, [text]);
    assert.ok(copied < frame.length * 4, `copied ${copied} bytes to decode a ${frame.length}-byte frame`);
  });
}
