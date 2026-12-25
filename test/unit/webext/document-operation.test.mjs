import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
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
  const scope = { tabId: 7, documentId: 'exact-child', signal: active.signal, check: async () => {} };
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
  const reply = await run({ action: 'fetch', url, format: 'auto', byteLimit: 1000 });
  assert.deepEqual([reply.status, reply.ok, reply.text], [410, false, 'summary']);
  const [[address, init]] = fetch.mock.calls.map(({ arguments: args }) => args);
  assert.equal(address, url);
  assert.equal(init.credentials, 'include');
  assert.equal(init.method, 'GET');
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
      byteLimit: 1000,
    }),
    /Call cancelled/,
  );
  await setImmediate();
  active.abort(new Error('Call cancelled'));
  await cancelled;
  assert.equal(pageSignal.aborted, true);
});

test('WebMCP calls the retained registration exactly once using object arguments', async (t) => {
  const original = { name: 'report', description: 'Read a report', inputSchema: { type: 'object' } };
  const getTools = t.mock.fn(async () => [original]);
  const executeTool = t.mock.fn(async (tool, params, options) => {
    assert.equal(tool, original);
    assert.deepEqual(params, { id: 8 });
    assert.equal(options.signal.aborted, false);
    return '{"matched":true}';
  });
  const { run } = fixture(t, { document: { modelContext: { getTools, executeTool } } });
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
