import assert from 'node:assert/strict';
import test from 'node:test';
import { controlledWorker } from '../../../../src/core/page/service-worker.js';

test('the injected worker observation requires the selected document and its current controller', (t) => {
  const origin = 'https://fixture.test';
  const navigator = { serviceWorker: undefined };
  for (const [key, value] of Object.entries({ navigator, location: { origin } })) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, key, prior);
      else delete globalThis[key];
    });
  }
  assert.ok(controlledWorker({ origin: 'https://elsewhere.test' }).error);
  assert.equal(controlledWorker({ origin }).scriptUrl, null);
  navigator.serviceWorker = {};
  assert.equal(controlledWorker({ origin }).scriptUrl, null);
  navigator.serviceWorker = { controller: { scriptURL: origin + '/worker.js' } };
  assert.equal(controlledWorker({ origin }).scriptUrl, origin + '/worker.js');
});
