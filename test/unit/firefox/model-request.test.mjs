import assert from 'node:assert/strict';
import test from 'node:test';
import { createFirefoxModelRequests } from '../../../src/firefox/model-request.js';

test('Firefox uses a parent API while the model waits and clears its heartbeat on failure', async () => {
  let heartbeat;
  let calls = 0;
  const reply = Promise.withResolvers();
  const runtime = {
    async getPlatformInfo() {
      calls++;
      throw new Error('Fixture runtime unavailable');
    },
  };
  const request = createFirefoxModelRequests(runtime, {
    request: () => reply.promise,
    setInterval(callback, ms) {
      assert.equal(ms, 20_000);
      heartbeat = callback;
      return callback;
    },
    clearInterval(callback) {
      assert.equal(callback, heartbeat);
      heartbeat = undefined;
    },
  });
  const result = request(new URL('https://fixture.test/'), { signal: new AbortController().signal });
  heartbeat();
  assert.equal(calls, 1);
  const fault = new Error('Fixture model failed');
  reply.reject(fault);
  await assert.rejects(result, fault);
  assert.equal(heartbeat, undefined);
});
