import assert from 'node:assert/strict';
import test from 'node:test';
import { BrowserToolError, readToolFailure } from '../../../src/protocol/errors.js';

test('wire error metadata accepts the documented codes and their exact retry flags', () => {
  assert.deepEqual(readToolFailure({ code: 'STALE_REF', retryable: true, extra: 'omitted' }), {
    code: 'STALE_REF',
    retryable: true,
  });
  assert.equal(readToolFailure({ code: 'STALE_REF', retryable: false }), undefined);
  assert.equal(readToolFailure({ code: 'NAVIGATION_CHANGED', retryable: 'false' }), undefined);
  assert.equal(readToolFailure({ code: 'NOT_A_TOOL_ERROR', retryable: true }), undefined);
  assert.equal(readToolFailure(undefined), undefined);
  const error = new BrowserToolError('Same message', { code: 'TIMEOUT', retryable: false });
  assert.equal(error.message, 'Same message');
  assert.deepEqual(readToolFailure(error.failure), { code: 'TIMEOUT', retryable: false });
});
