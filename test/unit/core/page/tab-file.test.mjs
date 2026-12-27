import assert from 'node:assert/strict';
import test from 'node:test';
import { tabFile } from '../../../../src/core/page/tab-file.js';

test('a failed file step returns its reason and release forgets the file', async () => {
  const key = 'fixture';
  const failed = await tabFile({ step: 'put', key, data: 'not base64!' });
  assert.equal(failed.ok, false);
  assert.equal(typeof failed.error, 'string');
  assert.deepEqual(await tabFile({ step: 'release', key }), { ok: true });
  assert.equal(globalThis.ainsepTabFiles.has(key), false);
});
