import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createChromePorts } from '../../src/chrome/ports.js';
import { createFirefoxPorts } from '../../src/firefox/ports.js';
import { fakeApi } from '../fixtures/extension-api.mjs';
import { globals } from '../fixtures/panel-dom.mjs';

test('both adapters execute the page text probe in the target document and forward its bounded result', async (t) => {
  const origin = 'https://fixture.test';
  const { window } = new JSDOM('<title>Fixture</title><main>First page</main>', { url: origin });
  t.after(() => window.close());
  globals(t, {
    document: window.document,
    location: window.location,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    getComputedStyle: window.getComputedStyle.bind(window),
  });
  const main = window.document.querySelector('main');
  // The document fixture has no layout engine. Give the visible landmark its measured text.
  main.getClientRects = () => [{ width: 100, height: 20 }];
  Object.defineProperty(main, 'innerText', { value: main.textContent });
  for (const [name, createPorts] of [
    ['chrome', createChromePorts],
    ['firefox', createFirefoxPorts],
  ]) {
    const { api } = fakeApi(name);
    const executeScript = t.mock.fn(async ({ target, func, args }) => [
      { documentId: target.documentIds[0], result: func(...args) },
    ]);
    api.scripting = { executeScript };
    const { browser } = createPorts(api);
    const request = { origin, offset: 0, maxChars: 5 };
    assert.deepEqual(await browser.pageText(7, 'fixture-document', request), {
      title: 'Fixture',
      source: 'main',
      text: 'First',
      offset: 0,
      totalChars: 10,
      truncated: true,
      nextOffset: 5,
    });
    assert.deepEqual(await browser.pageText(7, 'fixture-document', { ...request, offset: 5 }), {
      title: 'Fixture',
      source: 'main',
      text: ' page',
      offset: 5,
      totalChars: 10,
      truncated: false,
    });
    assert.deepEqual(
      executeScript.mock.calls.map(({ arguments: [{ target }] }) => target),
      [
        { tabId: 7, documentIds: ['fixture-document'] },
        { tabId: 7, documentIds: ['fixture-document'] },
      ],
      name,
    );
  }
});

test('both WebExtension ports deliver ref evaluation and signed-in fetch to an exact child document', async (t) => {
  const fixtureUrl = 'https://fixture.test/report';
  const { window } = new JSDOM('<button id="other">Report</button><button id="exact-child">Report</button>', {
    url: fixtureUrl,
  });
  t.after(() => window.close());
  const fetched = [];
  globals(t, {
    window,
    document: window.document,
    fetch: async (url, { method, credentials, signal }) => {
      fetched.push({ url, method, credentials, signal });
      const response = new Response('Fixture report', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      return Object.defineProperty(response, 'url', { value: fixtureUrl });
    },
  });
  const dispatch = (element, name) => element.dispatchEvent(new window.Event(name, { bubbles: true, composed: true }));
  const child = window.document.getElementById('exact-child');
  for (const createPorts of [createChromePorts, createFirefoxPorts]) {
    const name = createPorts === createChromePorts ? 'chrome' : 'firefox';
    const { api } = fakeApi(name);
    const scripts = [];
    api.scripting = {
      async executeScript({ target, world, func, args }) {
        scripts.push({ target, world, phase: args.at(-1).phase ?? args[0].action });
        return [{ documentId: target.documentIds[0], result: await func(...args) }];
      },
    };
    const { browser } = createPorts(api);
    const scope = { tabId: 7, documentId: 'exact-child', signal: new AbortController().signal, check: async () => {} };
    const request = { action: 'fetch', id: name, url: fixtureUrl, method: 'GET', format: 'auto' };
    assert.deepEqual(await browser.pageOperation(scope, request), {
      url: fixtureUrl,
      status: 200,
      ok: true,
      contentType: 'text/plain',
      format: 'text',
      text: 'Fixture report',
    });
    const eventName = `fixture-child-${name}`;
    const evaluated = await browser.evaluateElement({
      ...scope,
      expression: 'element => { element.dataset.read = "yes"; return element.id; }',
      eventName,
      deliver: async () => dispatch(child, eventName),
    });
    assert.deepEqual(evaluated, { type: 'string', value: '"exact-child"' });
    assert.equal(child.dataset.read, 'yes');
    delete child.dataset.read;
    assert.equal(window.document.getElementById('other').dataset.read, undefined);
    assert.deepEqual(
      scripts,
      ['arm', 'fetch', 'clear', 'arm', 'run', 'clear'].map((phase) => ({
        phase,
        target: { tabId: 7, documentIds: ['exact-child'] },
        world: 'MAIN',
      })),
      name,
    );
  }
  assert.deepEqual(
    fetched.map(({ url, method, credentials, signal }) => [url, method, credentials, signal.aborted]),
    [
      [fixtureUrl, 'GET', 'include', true],
      [fixtureUrl, 'GET', 'include', true],
    ],
  );
});
