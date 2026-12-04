import assert from 'node:assert/strict';
import test from 'node:test';
import { main } from '../../../../src/companion/ainsep.mjs';

test('importing the compatibility entry exposes the canonical CLI without running it', async (t) => {
  const write = t.mock.method(console, 'log', () => {});
  const error = t.mock.method(console, 'error', () => {});
  const entry = await import('../../../../apps/chrome-native-host/ainsep.mjs');
  assert.equal(entry.main, main, 'the shim exports the canonical main function');
  assert.equal(write.mock.callCount(), 0, 'import prints no CLI output');
  assert.equal(error.mock.callCount(), 0, 'import prints no usage or errors');
});
