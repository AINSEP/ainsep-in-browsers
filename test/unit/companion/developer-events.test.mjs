import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { developerEventWriter } from '../../../src/companion/developer-events.mjs';

test('event sinks emit one cursor gap for consecutive drops and resume after draining', () => {
  const stream = new EventEmitter();
  const expected = [];
  const write = developerEventWriter(stream, (event) => expected.push(event));
  const first = {
    type: 'developer-event',
    tabId: 7,
    generation: 'generation',
    subscriptionId: 'subscription',
    sequence: 1,
  };
  write(first);
  stream.writableNeedDrain = true;
  write({ ...first, sequence: 2 });
  write({ ...first, sequence: 3 });
  stream.emit('drain');
  assert.deepEqual(expected, [first]);
  stream.writableNeedDrain = false;
  stream.emit('drain');
  assert.deepEqual(expected[1], { ...first, endpoint: undefined, sequence: 3, gap: true, after: 1 });
  stream.destroyed = true;
  write({ ...first, sequence: 4 });
  stream.emit('close');
  assert.equal(expected.length, 2);
});
