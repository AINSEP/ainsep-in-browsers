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
