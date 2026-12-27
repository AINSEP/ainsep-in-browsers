import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import {
  callDocumentTool,
  fetchDocumentRequest,
  listDocumentTools,
  readDocumentBody,
} from '../../../src/core/page/page-request.js';
import { globals } from '../../fixtures/panel-dom.mjs';
import { runDocumentOperation } from '../../../src/webext/document-operation.js';

function fixture(t, patches = {}) {
  const calls = [];
  const api = {
    scripting: {
      async executeScript(request) {
        calls.push(request);
        return [{ result: await request.func(...request.args) }];
      },
    },
  };
  const active = new AbortController();
  const scope = {
    tabId: 7,
    documentId: 'exact-child',
    origin: 'https://fixture.test',
    signal: active.signal,
    check: async () => {},
  };
  const requests = Symbol.for('ainsep-page-requests');
  const registrations = Symbol.for('ainsep-webmcp-registrations');
  globals(t, { [requests]: new Map(), [registrations]: new Map(), ...patches });
  return { calls, active, run: (operation) => runDocumentOperation(api, scope, { id: 'one-call', ...operation }) };
}

test('fetch uses the exact document, ordinary credentials and cancellation', async (t) => {
  const url = 'https://fixture.test/report';
  const fetch = t.mock.fn(
    async () => new Response('summary', { status: 410, headers: { 'Content-Type': 'text/plain' } }),
  );
  const { calls, run } = fixture(t, { fetch });
  const headers = [{ name: 'x-fixture', value: 'yes' }];
  const reply = await run({ action: 'fetch', url, format: 'auto', method: 'PUT', headers, body: 'note' });
  assert.deepEqual([reply.status, reply.ok, reply.text], [410, false, 'summary']);
  const [[address, init]] = fetch.mock.calls.map(({ arguments: args }) => args);
  assert.equal(address, url);
  assert.equal(init.credentials, 'include');
  assert.deepEqual([init.method, init.headers, init.body], ['PUT', [['x-fixture', 'yes']], 'note']);
  assert.equal(init.signal.aborted, true, 'close the document-side request when the receipt is complete');
  assert.ok(calls.every(({ target, world }) => target.documentIds[0] === 'exact-child' && world === 'MAIN'));
  assert.equal(calls.length, 3);
});

test('live page requests are stopped after cancellation and do not need a new document', async (t) => {
  let pageSignal;
  const { active, run } = fixture(t, {
    fetch: async (_url, { signal }) => {
      pageSignal = signal;
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    },
  });
  const cancelled = assert.rejects(
    run({
      action: 'fetch',
      url: 'https://fixture.test/wait',
      format: 'text',
    }),
    /Call cancelled/,
  );
  await setImmediate();
  active.abort(new Error('Call cancelled'));
  await cancelled;
  assert.equal(pageSignal.aborted, true);
});

test('WebMCP calls the retained registration exactly once using object arguments', async (t) => {
  const frameWindow = {};
  const original = {
    window: frameWindow,
    name: 'report',
    description: 'Read a report',
    inputSchema: { type: 'object' },
  };
  const getTools = t.mock.fn(async () => [original]);
  const executeTool = t.mock.fn(async (tool, params, options) => {
    assert.equal(tool, original);
    assert.deepEqual(params, { id: 8 });
    assert.equal(options.signal.aborted, false);
    return '{"matched":true}';
  });
  const { run } = fixture(t, { window: frameWindow, document: { modelContext: { getTools, executeTool } } });
  const group = 'grant';
  const listed = await run({ action: 'list', group, offset: 0, ids: ['opaque'] });
  assert.equal(listed.available, true);
  assert.equal(listed.tools[0].toolId, 'opaque');
  const reply = await run({ action: 'call', group, toolId: 'opaque', args: { id: 8 } });
  assert.equal(reply.completed, true);
  assert.equal(executeTool.mock.callCount(), 1);
  executeTool.mock.mockImplementationOnce(async () => {
    throw new Error('Registration removed');
  });
  const failed = await run({ action: 'call', group, toolId: 'opaque', args: { id: 8 } });
  assert.deepEqual(failed, { name: 'report', completed: false, executionError: 'Registration removed' });
  await run({ phase: 'forget-tools', group });
  await assert.rejects(run({ action: 'call', group, toolId: 'opaque', args: {} }), /List the site/);
});

test('fetch handles an empty response and preserves binary bytes', async (t) => {
  const fetch = t.mock.fn(async () => new Response(null, { status: 204 }));
  const { run } = fixture(t, { fetch });
  const request = { action: 'fetch', url: 'https://fixture.test/report', format: 'auto' };
  const empty = await run(request);
  assert.deepEqual([empty.status, empty.format, empty.text], [204, 'text', '']);
  fetch.mock.mockImplementationOnce(
    async () =>
      new Response(new Uint8Array([0, 1, 255]), {
        headers: { 'Content-Type': 'application/octet-stream' },
      }),
  );
  assert.equal((await run(request)).data, 'AAH/');
});

test('a body too large for one script result comes back whole, in pieces', async (t) => {
  // The emoji straddles the piece boundary, so both of its halves must travel together.
  const text = `${'a'.repeat(16 * 1024 * 1024 - 1)}\u{1F600}tail`;
  const { calls, run } = fixture(t, { fetch: async () => new Response(text) });
  const reply = await run({ action: 'fetch', url: 'https://fixture.test/large', format: 'text' });
  assert.equal(reply.text === text, true);
  assert.equal(reply.held, undefined);
  const reads = calls.filter(({ func }) => func === readDocumentBody);
  assert.deepEqual(
    reads.map(({ args }) => args[0].offset),
    [0, 16 * 1024 * 1024 + 1],
  );
  assert.deepEqual(readDocumentBody({ id: 'one-call', offset: 0 }), {
    error: 'The document operation ended before its body was read.',
  });
});

test('discovery pages native registrations and never treats a registration-only API as available', async (t) => {
  const context = { registerTool() {} };
  const frameWindow = {};
  const { run } = fixture(t, { window: frameWindow, document: { modelContext: context } });
  const request = { action: 'list', group: 'fixture-group', offset: 0, ids: ['one'] };
  const unavailable = await run(request);
  assert.equal(unavailable.available, false);
  assert.match(unavailable.reason, /does not expose/u);
  const tool = {
    name: 'direct-call',
    source: frameWindow,
    async execute(args, { signal }) {
      assert.equal(signal.aborted, false);
      return args;
    },
  };
  globals(t, {
    Tool: class {
      execute() {}
    },
  });
  context.getTools = async () => [
    { name: 'another-frame', source: {}, execute() {} },
    tool,
    { name: 'other', window: frameWindow, execute() {} },
    { name: 'owner-unknown', execute() {} },
  ];
  const discovered = await run(request);
  assert.equal(discovered.nextOffset, 1);
  assert.equal(discovered.tools[0].name, 'direct-call');
  assert.equal(discovered.tools[0].inputSchema, undefined);
  const execution = await run({ action: 'call', group: request.group, toolId: 'one', args: { count: 4 } });
  assert.deepEqual(execution, { name: 'direct-call', completed: true, resultJson: '{"count":4}' });
  assert.equal((await run({ ...request, offset: 2 })).tools.length, 0);
});

test('HTML is transformed in the isolated world and JSON is identified in the signed-in page', async (t) => {
  const { window } = new JSDOM('<p>Present page</p>', { url: 'https://fixture.test' });
  t.after(() => window.close());
  const fetch = t.mock.fn(
    async () => new Response('<h1>Detached report</h1>', { headers: { 'Content-Type': 'Text/HTML; Charset=UTF-8' } }),
  );
  const { run, calls } = fixture(t, {
    fetch,
    document: window.document,
    location: window.location,
    DOMParser: window.DOMParser,
  });
  const request = { action: 'fetch', url: 'https://fixture.test/report' };
  const markdown = await run({ ...request, format: 'markdown' });
  assert.equal(markdown.format, 'markdown');
  assert.equal(markdown.markup, undefined);
  assert.ok(markdown.tokens.includes('Detached report'));
  const extract = calls.find(({ world }) => world === 'ISOLATED');
  assert.equal(extract.target.documentIds[0], 'exact-child');
  assert.equal((await run({ ...request, format: 'auto' })).format, 'text');
  fetch.mock.mockImplementation(async () => Response.json({ status: 'ready' }));
  assert.equal((await run({ ...request, format: 'auto' })).format, 'json');
  assert.equal((await run({ ...request, format: 'text' })).format, 'text');
  fetch.mock.mockImplementationOnce(async () => ({
    url: request.url,
    status: 200,
    ok: true,
    headers: new Headers(),
    body: {
      getReader: () => ({
        read: async () => ({ done: true }),
        cancel: async () => {
          throw new Error('Already closed.');
        },
        releaseLock() {},
      }),
    },
  }));
  assert.equal((await run({ ...request, format: 'text' })).text, '');
});

test('a cleared page request never dispatches fetch, discovery or execution', async (t) => {
  const executeTool = t.mock.fn();
  const getTools = t.mock.fn();
  const fetch = t.mock.fn();
  fixture(t, { document: { modelContext: { executeTool, getTools } }, fetch });
  const expected = { error: 'The document operation ended before dispatch.' };
  assert.deepEqual(await fetchDocumentRequest({ id: 'expired' }), expected);
  assert.deepEqual(await listDocumentTools({ id: 'expired' }), expected);
  assert.deepEqual(await callDocumentTool({ id: 'expired' }), expected);
  assert.equal(fetch.mock.callCount() + getTools.mock.callCount() + executeTool.mock.callCount(), 0);
});

test('WebMCP normalizes null, objects and non-Error site failures across native methods', async (t) => {
  const frameWindow = {};
  const direct = { name: 'direct', source: frameWindow, execute: async () => undefined };
  const older = { name: 'legacy', window: frameWindow };
  const executeTool = t.mock.fn(async () => ({ done: true }));
  const { run } = fixture(t, {
    window: frameWindow,
    document: { modelContext: { getTools: async () => [direct, older], executeTool } },
  });
  const group = 'group';
  await run({ action: 'list', offset: 0, ids: ['first', 'second'], group });
  const call = (toolId) => run({ action: 'call', group, toolId, args: {} });
  assert.equal((await call('first')).resultJson, 'null');
  assert.equal((await call('second')).resultJson, '{"done":true}');
  executeTool.mock.mockImplementationOnce(async () => null);
  assert.equal((await call('second')).resultJson, 'null');
  executeTool.mock.mockImplementationOnce(async () => {
    throw 'Site refused';
  });
  assert.equal((await call('second')).executionError, 'Site refused');
});

test('normalized response media types recognize mixed case, parameters and URL-encoded fields', async (t) => {
  const fetch = t.mock.fn(
    async () =>
      new Response('{"password":"secret"}', {
        headers: { 'Content-Type': 'Application/JSON; Charset=UTF-8' },
      }),
  );
  const { run } = fixture(t, { fetch });
  const request = { action: 'fetch', url: 'https://fixture.test/report', format: 'auto' };
  const json = await run(request);
  assert.deepEqual([json.contentType, json.format], ['application/json', 'json']);
  fetch.mock.mockImplementationOnce(
    async () =>
      new Response('password=secret', {
        headers: { 'Content-Type': 'Application/X-WWW-Form-Urlencoded; Charset=UTF-8' },
      }),
  );
  const form = await run(request);
  assert.deepEqual(
    [form.contentType, form.format, form.text],
    ['application/x-www-form-urlencoded', 'text', 'password=secret'],
  );
});
