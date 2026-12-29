import assert from 'node:assert/strict';
import test from 'node:test';
import { approvals, controllerFixture, origin, owner, tabId } from './fixture.mjs';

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
  await assert.rejects(call('browser_fetch', { url: 'chrome://settings' }), /URL the browser allows/u);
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
  assert.deepEqual([invalid.format, invalid.text, invalid.truncated], ['text', 'invalid', false]);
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
  assert.equal(await read(), '{"message": malformed card [masked]');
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

async function assertFetched(t, cases) {
  const texts = await fetchedTexts(
    t,
    cases.map(([input]) => input),
  );
  assert.deepEqual(
    texts,
    cases.map(([, expected]) => expected),
  );
}

test('a body which does not start like JSON is shown as text with tokens masked', async (t) => {
  await assertFetched(t, [
    ['<html>502 Bad Gateway', '<html>502 Bad Gateway'],
    ['Declined card 4111111111111111', 'Declined card [masked]'],
    [`)]}'\nnot json`, `)]}'\nnot json`],
  ]);
});

test('JSON cut off at the end stays readable and a cut private value is masked', async (t) => {
  await assertFetched(t, [
    ['{"title":"A long art', '{"title":"A long art'],
    ['{"title":"a\\u00', '{"title":"a\\u00'],
    ['{"id":1,"pass', '{"id":1,"pass'],
    ['{"ok":tr', '{"ok":tr'],
    ['[1,2.', '[1,2.'],
    ['[-', '[-'],
    ['{"token":"unterminated secret', '{"token":"[redacted]"'],
    ['{"pin":12e+', '{"pin":"[redacted]"'],
    [`{"a":"it's","pin":"1234","b":"x':1}`, `{"a":"it's","pin":"[redacted]","b":"x':1}`],
  ]);
});

test('a container under a private name is masked whole and the rest is kept', async (t) => {
  await assertFetched(t, [
    ['{"secrets":{"a":[1,{}]},"ok":true', '{"secrets":"[redacted]","ok":true'],
    ['{"cookies":[{"sid":"SECRET"},', '{"cookies":"[redacted]"'],
    [`)]}'\n{\n"cookie": {\n"sid":"SECRET"\n}\n}`, `)]}'\n{\n"cookie": "[redacted]"\n}`],
    ['{"list":{"a":1},"ok":true', '{"list":{"a":1},"ok":true'],
    ['{"cookie":{"a":1],"sid":"SECRET"', '[redacted]'],
  ]);
});

test('an unreadable shape is hidden only when it names something private', async (t) => {
  const shown = ["{'user':'ada', 'spinner': 1}", '{"a":"one" "two"}', '{"a":1,} // trailing'];
  const hidden = [
    '{"token":bare secret,"ok":true}',
    '{"token":"first" "second","ok":true}',
    '{"token",:"secret"',
    '{"pin":true false}',
    String.raw`{'pa\u0073sword':'secret'}`,
  ];
  await assertFetched(t, [...shown.map((text) => [text, text]), ...hidden.map((text) => [text, '[redacted]'])]);
});

test('a long response cut off inside a string is returned readable', async (t) => {
  const input = `{"items":[${'{"title":"Fixture article"},'.repeat(200)}{"title":"Cut off in the midd`;
  await assertFetched(t, [[input, input]]);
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

test('a fetch sends its method, headers and body, and a payment request waits for approval', async (t) => {
  const answer = { format: 'text', text: 'done', contentType: 'text/plain', status: 200, ok: true };
  const pageOperation = t.mock.fn(async () => answer);
  const { call, controller, panel } = await controllerFixture(t, { browser: { pageOperation } });
  const headers = [{ name: 'content-type', value: 'application/json' }];
  await call('browser_fetch', { url: '/notes', method: 'patch', headers, body: '{}' });
  const sent = pageOperation.mock.calls[0].arguments[1];
  assert.deepEqual([sent.method, sent.headers, sent.body], ['PATCH', headers, '{}']);
  await call('browser_fetch', { url: '/checkout' });
  const read = pageOperation.mock.calls[1].arguments[1];
  assert.deepEqual([read.method, read.headers, 'body' in read], ['GET', [], false]);

  const paying = call('browser_fetch', { url: '/v1/payments', method: 'POST', body: 'amount=1' });
  const [card] = await approvals(panel);
  assert.equal(card.description, `POST ${origin}/v1/payments`);
  assert.equal(pageOperation.mock.callCount(), 2, 'send nothing before the answer');
  controller.finishApproval(card.id, true);
  assert.equal((await paying).text, 'done');

  const declined = call('browser_fetch', { url: '/buy?action=pay', method: 'POST' });
  controller.finishApproval((await approvals(panel))[0].id, false);
  await assert.rejects(declined, /declined this action/u);
  assert.equal(pageOperation.mock.callCount(), 3);
});

test('every DELETE request waits for approval, one card for each', async (t) => {
  const answer = { format: 'text', text: 'gone', contentType: 'text/plain', status: 200, ok: true };
  const pageOperation = t.mock.fn(async () => answer);
  const { call, controller, panel } = await controllerFixture(t, { browser: { pageOperation } });
  for (const sent of [0, 1]) {
    const deleting = call('browser_fetch', { url: '/notes/1', method: 'delete' });
    const [card] = await approvals(panel);
    assert.equal(card.description, `DELETE ${origin}/notes/1`);
    assert.equal(pageOperation.mock.callCount(), sent, 'send nothing before the answer');
    controller.finishApproval(card.id, true);
    assert.equal((await deleting).text, 'gone');
  }
});

test('client approvals cover ordinary HTTP deletes and leave payment addresses to the sidebar', async (t) => {
  const answer = { format: 'text', text: 'gone', contentType: 'text/plain', status: 200, ok: true };
  const pageOperation = t.mock.fn(async () => answer);
  const { controller, panel, share } = await controllerFixture(t, { browser: { pageOperation } });
  const agent = 'agent:with-cards';
  controller.connect(agent, 'Client with cards', { clientApprovals: true });
  await share({ owner: agent, panel: agent, transfer: true });
  const remove = (url) => controller.call(agent, 'browser_fetch', { args: { tabId, url, method: 'DELETE' } });

  await remove('/notes/1');
  assert.deepEqual(panel().approvals, []);
  const payment = assert.rejects(remove('/payments/1'), /declined this action/);
  const [card] = await approvals(panel);
  assert.equal(card.description, `DELETE ${origin}/payments/1`);
  assert.equal(pageOperation.mock.callCount(), 1);
  controller.finishApproval(card.id, false);
  await payment;
});
