import assert from 'node:assert/strict';
import test from 'node:test';
import { maxLogReplyBytes } from '../../../src/core/activity-log.js';
import { headerValue, redactBody, redactHeaders } from '../../../src/core/network-details.js';

test('network headers redact credentials independently of header case', () => {
  const headers = {
    Authorization: 'fake',
    Cookie: 'fake',
    'set-cOOkie': 'fake',
    'X-API-Key': 'fake',
    'x-trace-id': 'test',
  };
  assert.equal(headerValue(headers, 'authorization'), 'fake');
  assert.equal(headerValue(headers, 'missing'), undefined);
  assert.deepEqual(redactHeaders(headers), {
    Authorization: '[redacted]',
    Cookie: '[redacted]',
    'set-cOOkie': '[redacted]',
    'X-API-Key': '[redacted]',
    'x-trace-id': 'test',
  });
});

test('structured request and response data redact sensitive names and expose platform omissions', () => {
  const body = '{"password":"fake","details":{"card_number":"fake","status":"ok"},"array":[1,2]}';
  assert.deepEqual(redactBody(body, 'application/vnd.fixture+json; charset=utf-8'), {
    format: 'json',
    body: { password: '[redacted]', details: { card_number: '[redacted]', status: 'ok' }, array: [1, 2] },
  });
  assert.deepEqual(redactBody(body, 'application/json').body.array, [1, 2]);
  assert.deepEqual(redactBody('item=one&item=two&passcode=fake', 'application/x-www-form-urlencoded'), {
    format: 'form',
    body: [
      ['item', 'one'],
      ['item', 'two'],
      ['passcode', '[redacted]'],
    ],
  });
  assert.deepEqual(redactBody('null', 'application/json'), { unavailable: 'unstructured' });
  assert.deepEqual(redactBody('"free text"', 'application/json'), { unavailable: 'unstructured' });
  assert.deepEqual(redactBody('broken', 'application/json'), { unavailable: 'invalid JSON' });
  assert.deepEqual(redactBody('unknown text', 'text/html'), { unavailable: 'content type cannot be redacted' });
  assert.deepEqual(redactBody('unknown text'), { unavailable: 'content type cannot be redacted' });
  assert.deepEqual(redactBody(undefined), { unavailable: 'not captured' });
  assert.deepEqual(redactBody('x'.repeat(maxLogReplyBytes + 1), 'application/json'), {
    unavailable: 'exceeds diagnostic reply size',
  });
});
