import assert from 'node:assert/strict';
import { maxMessageBytes } from '../../../src/protocol/tools.js';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { encodeMessage, readMessages } from '../../../src/companion/wire.mjs';

test('the bridge decodes fragmented native and newline frames and joined frames', () => {
  for (const native of [true, false]) {
    const stream = new PassThrough();
    const messages = [];
    readMessages(stream, { native, onMessage: (message) => messages.push(message), onError: assert.fail });
    const first = encodeMessage({ id: 1, fixture: '🌲' }, native);
    for (const byte of first.subarray(0, -1)) stream.write(Buffer.from([byte]));
    assert.deepEqual(messages, []);
    stream.write(Buffer.concat([first.subarray(-1), encodeMessage({ id: 2 }, native)]));
    assert.deepEqual(messages, [{ id: 1, fixture: '🌲' }, { id: 2 }]);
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
