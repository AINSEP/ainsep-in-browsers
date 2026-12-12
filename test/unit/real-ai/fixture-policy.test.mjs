import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bindFixtureClick, completedState, fixtureHandler, initialState } from '../../e2e/real-ai/fixture.mjs';
import { acceptsCall, checkToolTrace, fixtureTools, toolNames } from '../../e2e/real-ai/policy.mjs';

const nonce = '0123456789abcdef0011223344556677';
const scriptNonce = '000000000000000000000000000000bc';
const url = 'http://127.0.0.1:41000/open-and-click';
const tab = 19;

const calls = [
  { name: 'browser_open', arguments: { url } },
  { name: 'browser_snapshot', arguments: { tabId: tab, includeText: true } },
  { name: 'browser_type', arguments: { tabId: tab, selector: '#note', text: nonce } },
  { name: 'browser_click', arguments: { tabId: tab, selector: '#apply', gesture: 'click' } },
];

test('only the exact expected call, argument keys, targets and tab are permitted at each step', () => {
  for (const [index, call] of calls.entries()) {
    const state = { url, index, tab };
    assert.equal(acceptsCall(call, state), true);
    assert.equal(acceptsCall(call, { ...state, pending: true }), false);
    assert.equal(acceptsCall(call, { ...state, index: index + 1 }), false);
    assert.equal(acceptsCall({ ...call, arguments: { ...call.arguments, frameId: 0 } }, state), false);
    assert.equal(acceptsCall({ ...call, arguments: null }, state), false);
    assert.equal(acceptsCall({ ...call, arguments: Object.values(call.arguments) }, state), false);
  }
  const rejects = [
    [1, { tabId: '19', includeText: true }],
    [1, { tabId: 20, includeText: true }],
    [1, { tabId: tab, includeText: false }],
    [2, { tabId: tab, selector: 'input', text: nonce }],
    [2, { tabId: tab, selector: '#note', text: 'foreign input' }],
    [3, { tabId: tab, selector: '#apply', gesture: 'double' }],
    [3, { tabId: tab, selector: '#note', gesture: 'click' }],
  ];
  for (const [index, args] of rejects) {
    assert.equal(acceptsCall({ name: calls[index].name, arguments: args }, { url, index, tab }), false);
  }
  assert.equal(acceptsCall({ name: 'browser_evaluate', arguments: {} }, { url, index: 0, tab }), false);
});

test('open rejects alternate protocols, ports, origins and equivalent but nonliteral URLs', () => {
  for (const alternate of [
    'file:///tmp/open-and-click',
    'chrome://settings/',
    'chrome-extension://fixture/',
    'javascript:void(0)',
    'data:text/html,fixture',
    'http://127.0.0.1:41001/open-and-click',
    'http://localhost:41000/open-and-click',
    'http://127.0.0.1:41000/elsewhere',
    url + '?query',
    url + '#fragment',
    'http://localhost@127.0.0.1:41000/open-and-click',
    'http://2130706433:41000/open-and-click',
  ]) {
    assert.equal(acceptsCall({ name: 'browser_open', arguments: { url: alternate } }, { url, index: 0 }), false);
  }
});

test('the published tool subset describes the same four strict shapes as the validator', () => {
  const upstream = [...toolNames, 'browser_evaluate'].map((name) => ({ name, description: name }));
  const tools = fixtureTools(url, upstream);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    toolNames,
  );
  for (const [index, { inputSchema }] of tools.entries()) {
    assert.equal(inputSchema.additionalProperties, false);
    assert.deepEqual(inputSchema.required, Object.keys(calls[index].arguments));
  }
  assert.equal(tools[0].inputSchema.properties.url.const, url);
});

test('only four ordered successful calls count as MCP evidence', () => {
  const trace = toolNames.map((name) => ({ name, outcome: 'succeeded' }));
  assert.equal(checkToolTrace(trace), true);
  assert.equal(checkToolTrace(trace.slice(0, -1)), false);
  assert.equal(checkToolTrace([...trace, trace[0]]), false);
  assert.equal(checkToolTrace([...trace].reverse()), false);
  assert.equal(checkToolTrace([{ ...trace[0], outcome: 'started' }, ...trace.slice(1)]), false);
});

function serve(method, url) {
  const result = {};
  const response = {
    writeHead(code, headers) {
      Object.assign(result, { code, headers });
      return this;
    },
    end(body) {
      result.body = body;
    },
  };
  fixtureHandler({ nonce, scriptNonce })({ method, url }, response);
  return result;
}

test('the fixture serves one noncacheable page and uses a separate CSP nonce for the script', () => {
  const { code, headers, body } = serve('GET', '/open-and-click');
  assert.equal(code, 200);
  assert.equal(headers['Cache-Control'], 'no-store');
  assert.equal(
    headers['Content-Security-Policy'],
    `default-src 'none'; script-src 'nonce-${scriptNonce}'; connect-src 'none'; form-action 'none'`,
  );
  assert.ok(body.includes(`<script nonce="${scriptNonce}">`));
  assert.ok(body.includes(`<code>${nonce}</code>`));
  assert.ok(body.includes('id="note"'));
  assert.ok(body.includes('id="result"'));
  assert.equal(serve('POST', '/open-and-click').code, 403);
  assert.equal(serve('HEAD', '/open-and-click').code, 403);
  assert.equal(serve('GET', '/').code, 404);
  assert.equal(serve('GET', '/open-and-click?query').code, 404);
});

function fixtureElements() {
  let click;
  const note = { value: initialState.note };
  const result = { textContent: initialState.result, dataset: { clicks: initialState.clicks } };
  const button = {
    addEventListener: (name, handler) => {
      assert.equal(name, 'click');
      click = handler;
    },
  };
  const elements = { '#note': note, '#result': result, '#apply': button };
  bindFixtureClick({ querySelector: (selector) => elements[selector] });
  return {
    note,
    click: (isTrusted) => click({ isTrusted }),
    state: () => ({ note: note.value, result: result.textContent, clicks: result.dataset.clicks }),
  };
}

test('the page only writes the transformed input for one trusted click', () => {
  const fixture = fixtureElements();
  assert.deepEqual(fixture.state(), initialState);
  fixture.note.value = nonce;
  fixture.click(true);
  assert.deepEqual(fixture.state(), { note: nonce, result: '7766554433221100fedcba9876543210', clicks: '1' });
  assert.deepEqual(fixture.state(), completedState(nonce));
  fixture.click(true);
  assert.deepEqual(fixture.state(), { note: nonce, result: 'Invalid click', clicks: '2' });

  const untrusted = fixtureElements();
  untrusted.note.value = nonce;
  untrusted.click(false);
  assert.deepEqual(untrusted.state(), { note: nonce, result: 'Invalid click', clicks: '1' });
  untrusted.click(true);
  assert.deepEqual(untrusted.state(), { note: nonce, result: 'Invalid click', clicks: '2' });
});
