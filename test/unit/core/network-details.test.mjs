import assert from 'node:assert/strict';
import test from 'node:test';
import {
  headerValue,
  redactBody,
  redactHeaders,
  redactText,
  redactUrl,
  createBodyStore,
  maxBodyBytes,
} from '../../../src/core/network-details.js';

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
  assert.deepEqual(redactBody('a,b', 'text/csv'), { unavailable: 'content type cannot be redacted' });
  assert.deepEqual(redactBody('unknown text'), { unavailable: 'content type cannot be redacted' });
  assert.deepEqual(redactBody(undefined), { unavailable: 'not captured' });
  assert.deepEqual(redactBody('x'.repeat(maxBodyBytes + 1), 'application/json'), {
    unavailable: 'exceeds the largest retained body',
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

test('text bodies are kept with secrets masked in prose, markup, XML and scripts', () => {
  const text = (body, type) => redactBody(body, type).body;
  const page = text(
    '<meta name="csrf-token" content="fake-meta"><input type=password value=fake-field><p title="a>b">Hello</p>',
    'text/html; charset=utf-8',
  );
  assert.equal(
    page,
    '<meta name="csrf-token" content="[redacted]"><input type=password value="[redacted]"><p title="a>b">Hello</p>',
  );
  assert.equal(
    text('<a><wsse:Password>fake-xml</wsse:Password><token><![CDATA[fake<cdata]]></token></a>', 'application/soap+xml'),
    '<a><wsse:Password>[redacted]</wsse:Password><token>[redacted]</token></a>',
  );
  const script = text('const password = "fake-script"; go("Bearer fake-bearer-value");', 'application/javascript');
  assert.ok(!script.includes('fake-script') && !script.includes('fake-bearer-value'));
  assert.equal(text(' a1b2c3d4e5f6g7h8.i9 ', 'text/plain'), '[redacted]');
  const session = 'eyJmYWtl.eyJmYWtl.c2lnbmF0dXJl';
  assert.equal(text(`session ${session} ended`, 'text/plain'), 'session [redacted] ended');
});

test('a private element hides the child elements it holds', () => {
  const body = [
    '<a><password><value>first</value></password><client_secret><![CDATA[second]]></client_secret>',
    '<token/><token><unclosed><b><c>kept</c></b></a>',
  ].join('');
  const { body: shown } = redactBody(body, 'application/xml');
  assert.doesNotMatch(shown, /first|second/);
  assert.match(shown, /<password>\[redacted\]<\/password>/);
  assert.match(shown, /kept/);
});

test('a full body store releases the oldest bodies and always keeps the newest', () => {
  const keep = createBodyStore(10);
  const details = [{ body: 'first' }, { body: 'second' }, { body: 'third' }];
  keep(details[0], 'body', 6);
  keep(details[1], 'body', 6);
  assert.deepEqual(details[0].body, { unavailable: 'released to make room for newer bodies' });
  assert.equal(details[1].body, 'second');
  keep(details[2], 'body', 20);
  assert.equal(details[1].body.unavailable, 'released to make room for newer bodies');
  assert.equal(details[2].body, 'third');
});
