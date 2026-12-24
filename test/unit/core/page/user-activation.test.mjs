import assert from 'node:assert/strict';
import test from 'node:test';
import { userWasActive } from '../../../../src/core/page/user-activation.js';

test('the page reports whether it was ever used', (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  t.after(() => Object.defineProperty(globalThis, 'navigator', original));
  for (const hasBeenActive of [true, false]) {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { userActivation: { hasBeenActive } },
    });
    assert.equal(userWasActive(), hasBeenActive);
  }
});
