import assert from 'node:assert/strict';
import test from 'node:test';
import { controllerFixture, origin, owner, tabId } from './fixture.mjs';

function readFile(controller, fileId) {
  return controller.call(owner, 'browser_artifact', { args: { action: 'read', fileId } });
}

test('fetch resolves against the shared document and paginates a complete redacted report', async (t) => {
  const token = 'fixture-auth-token';
  const card = '4242 4242 4242 4242';
  const text = JSON.stringify({ message: 'é'.repeat(2000), token, accessToken: token, display: card });
  const pageOperation = t.mock.fn(async () => ({
    format: 'json',
    text,
    contentType: 'application/json',
    status: 410,
    ok: false,
  }));
  const { call, controller } = await controllerFixture(t, { browser: { pageOperation } });
  const fetched = await call('browser_fetch', { url: 'report', maxChars: 1000 });
  const [target, request] = pageOperation.mock.calls[0].arguments;
  assert.equal(target.documentId, 'root');
  assert.equal(target.tabId, tabId);
  assert.equal(request.action, 'fetch');
  assert.equal(request.url, origin + '/report');
  assert.equal(request.format, 'auto');
  assert.equal(fetched.format, 'json');
  assert.equal(fetched.status, 410);
  assert.equal(fetched.truncated, true);
  assert.equal(fetched.nextOffset, 1000);
  const file = await readFile(controller, fetched.file.fileId);
  const decoded = JSON.parse(file.text);
  assert.equal(decoded.message.length, 2000);
  assert.equal(decoded.accessToken, '[redacted]');
  assert.equal(decoded.display, '[masked]');
  await assert.rejects(call('browser_fetch', { url: 'about:blank' }), /HTTP\(S\)/u);
  assert.equal(pageOperation.mock.callCount(), 1);
});

test('plain, HTML, malformed JSON and binary responses follow their content paths', async (t) => {
  const base = { url: origin + '/final', status: 200, ok: true };
  const pageOperation = t.mock.fn();
  const { call } = await controllerFixture(t, { browser: { pageOperation } });
  const fetch = (result, options = {}) => {
    pageOperation.mock.mockImplementationOnce(async () => ({ ...base, ...result }));
    return call('browser_fetch', { url: '/report', ...options });
  };
  const html = {
    tokens: [{ tag: 'heading', level: 1 }, 'Summary', { end: 'heading' }, { tag: 'br' }, 'Details'],
    contentType: 'text/html',
  };
  assert.equal((await fetch({ ...html, format: 'markdown' })).text, '# Summary\n\nDetails');
  assert.equal((await fetch({ ...html, format: 'text' })).text, 'Summary\nDetails');
  const invalid = await fetch({ format: 'json', contentType: 'application/json', text: 'invalid' });
  assert.deepEqual([invalid.format, invalid.text, invalid.truncated], ['text', '[redacted]', false]);
  const jsonAsText = await fetch({ format: 'text', contentType: 'application/json', text: '{"password":"fixture"}' });
  assert.deepEqual([jsonAsText.format, jsonAsText.text], ['text', '{"password":"[redacted]"}']);
  const binary = await fetch({ format: 'binary', contentType: '', data: 'AAEC' });
  assert.equal(binary.file.mimeType, 'application/octet-stream');
  assert.equal(binary.file.bytes, 3);
});

test('WebMCP registers opaque IDs to the listed document and returns masked invocation receipts', async (t) => {
  const siteTools = t.mock.fn(async (_scope, operation) => {
    if (operation.phase) return { cleared: true };
    if (operation.action === 'list') {
      return {
        available: true,
        tools: [
          {
            toolId: operation.ids[0],
            name: 'check',
            description: 'Report',
            title: 'Check report',
            inputSchema:
              '{"type":"object","properties":{"password":{"type":"string","description":"Bearer abcdefghijklmnop"}}}',
            annotations: { readOnlyHint: true },
          },
          { toolId: operation.ids[1], name: 'malformed', description: '', inputSchema: '{', annotations: [true] },
        ],
      };
    }
    return { name: 'check', completed: true, resultJson: '{"count":2,"password":"fixture"}' };
  });
  const { call, state, child } = await controllerFixture(t, { devtools: { siteTools } });
  const list = await call('browser_webmcp', { action: 'list', frameId: child.frameId, offset: 4 });
  const [{ toolId, frameId }] = list.tools;
  assert.equal(frameId, child.frameId);
  assert.equal(list.tools[0].title, 'Check report');
  assert.deepEqual(list.tools[0].inputSchema.properties.password, { type: 'string', description: '[masked]' });
  assert.deepEqual(list.tools[0].annotations, { readOnlyHint: true });
  assert.equal(list.tools[1].inputSchema, undefined);
  assert.equal(list.tools[1].annotations, undefined);
  const [scope, operation] = siteTools.mock.calls[0].arguments;
  assert.equal(scope.documentId, child.documentId);
  assert.equal(operation.offset, 4);
  const args = { action: 'call', toolId, arguments: { name: 'test' } };
  const result = await call('browser_webmcp', args);
  assert.deepEqual(result.result, { count: 2, password: '[redacted]' });
  assert.equal(siteTools.mock.calls[1].arguments[1].args.name, 'test');
  siteTools.mock.mockImplementationOnce(async () => ({
    name: 'check',
    completed: false,
    executionError: 'Unregistered',
  }));
  const failed = await call('browser_webmcp', args);
  assert.deepEqual([failed.completed, failed.error], [false, 'Unregistered']);
  state.frames = state.frames.map((frame) => (frame === child ? { ...child, documentId: 'replaced' } : frame));
  await assert.rejects(call('browser_webmcp', args), /document changed/u);
  await assert.rejects(
    call('browser_webmcp', { action: 'call', toolId: '00000000-0000-4000-8000-000000000000' }),
    /WebMCP discovery/u,
  );
});

test('plain page fetch continuation retains complete text and absent WebMCP ports report unavailable', async (t) => {
  const text = 'Visible report '.repeat(150);
  const pageOperation = async () => ({ format: 'text', text, contentType: 'text/plain', status: 200, ok: true });
  const { call, controller } = await controllerFixture(t, { browser: { pageOperation } });
  const pending = await call('browser_fetch', { url: '/report', maxChars: 1000 });
  assert.equal(pending.file.mimeType, 'text/plain');
  assert.equal((await readFile(controller, pending.file.fileId)).text, text);
  await assert.rejects(call('browser_webmcp', { action: 'list' }), /unavailable/u);
});

test('main-document WebMCP calls default to empty arguments and expose only masked text', async (t) => {
  const siteTools = t.mock.fn(async (scope, operation) => {
    assert.equal(scope.documentId, 'root');
    if (operation.phase) return {};
    if (operation.action === 'list') {
      assert.equal(operation.offset, 0);
      return { available: true, tools: [{ toolId: operation.ids[0], name: 'plain', description: '' }] };
    }
    assert.deepEqual(operation.args, {});
    return { name: 'plain', completed: true, resultJson: 'Card 4242 4242 4242 4242' };
  });
  const { call } = await controllerFixture(t, { devtools: { siteTools } });
  const { tools } = await call('browser_webmcp', { action: 'list' });
  assert.equal((await call('browser_webmcp', { action: 'call', toolId: tools[0].toolId })).result, 'Card [masked]');
});

test('URL-encoded page content redacts secrets with duplicate parameters preserved', async (t) => {
  const pageOperation = async (_scope, { format }) => ({
    contentType: 'application/x-www-form-urlencoded',
    format: format === 'auto' ? 'text' : format,
    text: 'entry=one&entry=two&password=secret',
  });
  const { call } = await controllerFixture(t, { browser: { pageOperation } });
  const url = '/form-receipt';
  const { text, format } = await call('browser_fetch', { url });
  assert.equal(format, 'text');
  const entries = [
    ['entry', 'one'],
    ['entry', 'two'],
    ['password', '[redacted]'],
  ];
  assert.deepEqual([...new URLSearchParams(text)], entries);
  const json = await call('browser_fetch', { url, format: 'json' });
  assert.equal(json.format, 'json');
  assert.deepEqual(JSON.parse(json.text), entries);
});

test('page fetch redacts names from newline-delimited and malformed JSON before returning text', async (t) => {
  const broken = String.raw`{"pass\u0077ord": "private-value"`;
  const responses = [
    {
      contentType: 'application/x-ndjson',
      text: ['{"password":"first","id":1}', '', broken, '{token:"third"', '{"note":"last"}'].join('\n'),
    },
    { contentType: 'application/json', text: '{"id":1}\n\n{"password":"second"}' },
    { contentType: 'application/json', text: broken },
    { contentType: 'application/json', text: "{'password':secret," },
    { contentType: 'application/json', text: String.raw`{"password\q": "private-value"` },
    { contentType: '', text: broken },
    { contentType: 'application/json', text: '{"message": malformed card 4111111111111111' },
  ];
  const pageOperation = async () => ({ format: 'json', ...responses.shift() });
  const { call } = await controllerFixture(t, { browser: { pageOperation } });
  const read = async () => (await call('browser_fetch', { url: '/report' })).text;
  const maskedBroken = String.raw`{"pass\u0077ord": "[redacted]"`;
  assert.equal(await read(), `{"password":"[redacted]","id":1}\n\n${maskedBroken}\n[redacted]\n{"note":"last"}`);
  assert.equal(await read(), '{"id":1}\n\n{"password":"[redacted]"}');
  assert.equal(await read(), maskedBroken);
  assert.equal(await read(), '[redacted]');
  assert.equal(await read(), '[redacted]');
  assert.equal(await read(), maskedBroken);
  assert.equal(await read(), '[redacted]');
});

async function fetchedTexts(t, inputs) {
  const responses = inputs.map((text) => ({ format: 'json', contentType: 'application/json', text }));
  const pageOperation = async () => responses.shift();
  const { call } = await controllerFixture(t, { browser: { pageOperation } });
  const texts = [];
  while (texts.length < inputs.length) texts.push((await call('browser_fetch', { url: '/report' })).text);
  return texts;
}

test('malformed JSON keeps everything but the private values', async (t) => {
  const cases = [
    [`)]}'\n{"nextPageToken":"one","items":[1]}`, `)]}'\n{"nextPageToken":"[redacted]","items":[1]}`],
    ['{"nextPageToken":"two","items":[1,', '{"nextPageToken":"[redacted]","items":[1,'],
    ['{"token":"a"}{"token":"b","ok":true}', '{"token":"[redacted]"}{"token":"[redacted]","ok":true}'],
    ['{"authorization":"Bearer abc def","ok":true', '{"authorization":"[redacted]","ok":true'],
    ['{"api key":"[redacted]SECRET",', '{"api key":"[redacted]",'],
    ['{"note":"4111111111111111",', '{"note":"[masked]",'],
  ];
  const texts = await fetchedTexts(
    t,
    cases.map(([input]) => input),
  );
  assert.deepEqual(
    texts,
    cases.map(([, expected]) => expected),
  );
});

test('a body which is not plain JSON is hidden whole', async (t) => {
  const inputs = [
    '{"token":"unterminated secret',
    '{"token":bare secret,"ok":true}',
    '{"token":"first" "second","ok":true}',
    '{"token",:"secret"',
    '{"secrets":{"a":1},"ok":true',
    `)]}'\n{\n"cookie": {\n"sid":"SECRET"\n}\n}`,
    `{"a":"it's","pin":"1234","b":"x':1}`,
  ];
  assert.deepEqual(
    await fetchedTexts(t, inputs),
    inputs.map(() => '[redacted]'),
  );
});

test('a long string of escaped quotes is masked in linear time', async (t) => {
  const input = `)]}'\n{"h":"${'\\"'.repeat(100_000)}"}`;
  const pageOperation = async () => ({ format: 'json', contentType: 'application/json', text: input });
  const { call } = await controllerFixture(t, { browser: { pageOperation } });
  const started = performance.now();
  const reply = await call('browser_fetch', { url: '/report' });
  // Linear reading takes milliseconds. Rescanning the string from each quote takes far longer than this.
  assert.ok(performance.now() - started < 5000);
  assert.equal(reply.totalChars, input.length);
});
