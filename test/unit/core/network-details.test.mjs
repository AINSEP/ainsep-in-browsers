import assert from 'node:assert/strict';
import test from 'node:test';
import { maxLogReplyBytes } from '../../../src/core/activity-log.js';
import { headerValue, redactBody, redactHeaders, redactText, redactUrl } from '../../../src/core/network-details.js';

test('diagnostic text masks complete credential headers and query fields inside URLs', () => {
  const examples = [
    ['Authorization: Bearer abcdefghijklmnop1234', 'Authorization: "[redacted]"'],
    ['authorization=Basic dXNlcjpwYXNz', 'authorization="[redacted]"'],
    ['Cookie: a=b; session=xyz', 'Cookie: "[redacted]"'],
    ['x https://a.test/?access_token=abc123&x=1', 'x https://a.test/?access_token=%5Bredacted%5D&x=1'],
    [
      'link [site](https://a.test/?access_token=abc123&x=1)',
      'link [site](https://a.test/?access_token=%5Bredacted%5D&x=1)',
    ],
    [
      'x [https://a.test/?access_token=abc123&x=1](https://a.test/?access_token=abc123&x=1)',
      'x [https://a.test/?access_token=%5Bredacted%5D&x=1](https://a.test/?access_token=%5Bredacted%5D&x=1)',
    ],
    [
      'IPv6 [http://[::1]/archived(v1)?access_token=abc123&x=1]',
      'IPv6 [http://[::1]/archived(v1)?access_token=%5Bredacted%5D&x=1]',
    ],
    ['(https://a.test/?access_token=abc123 with notes', '(https://a.test/?access_token=%5Bredacted%5D with notes'],
  ];
  for (const [input, expected] of examples) assert.equal(redactText(input), expected);
  assert.equal(redactText('Cookie: a=b; session=xyz\nKeep this line'), 'Cookie: "[redacted]"\nKeep this line');
  assert.equal(redactText('invalid http://?'), 'invalid http://?');
  assert.equal(redactText('token=mini tail'), 'token="[redacted]" tail');
  assert.equal(redactText('password=http://[::1]/private'), 'password="[redacted]"');
});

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

test('URL and redirect header redaction retains query order, repeated keys and safe header values', () => {
  const original = 'https://user:password@fixture.test/path?item=a&token=secret&item=b#secret';
  assert.equal(redactUrl(original), 'https://fixture.test/path?item=a&token=%5Bredacted%5D&item=b');
  assert.equal(redactUrl('file:///private/local'), 'file:');
  assert.equal(redactUrl('bad url'), '');
  assert.equal(redactUrl('https://fixture.test/?item=a%20b'), 'https://fixture.test/?item=a%20b');
  assert.deepEqual(redactHeaders({ Location: '/next?password=secret', 'X-Trace': 'ok' }, original), {
    Location: 'https://fixture.test/next?password=%5Bredacted%5D',
    'X-Trace': 'ok',
  });
  assert.deepEqual(redactHeaders({ Location: 'next?password=secret' }), { Location: 'next?password=%5Bredacted%5D' });
  assert.deepEqual(redactHeaders({ Location: '/next' }), { Location: '/next' });
  assert.deepEqual(redactHeaders({ Location: '//fixture.test/next' }), { Location: 'https://fixture.test/next' });
  assert.deepEqual(redactHeaders({ Binary: undefined }), { Binary: '' });
});

test('request-target masking preserves asterisk form and parses encoded query parameters', () => {
  assert.equal(redactHeaders({ ':path': '*' })[':path'], '*');
  assert.equal(redactHeaders({ ':path': '/items?TOKEN=fake&sort=1' })[':path'], '/items?TOKEN=%5Bredacted%5D&sort=1');
});

test('mixed diagnostic text masks quoted containers and incomplete credentials', () => {
  const content = '{"password":{"value":"escaped \\" plus } secret"},"visible":"kept"} trailing';
  assert.equal(redactText(content), '{"password":"[redacted]","visible":"kept"} trailing');
  assert.equal(redactText('metadata token:[{"value":"secret"'), 'metadata token:"[redacted]"');
});
