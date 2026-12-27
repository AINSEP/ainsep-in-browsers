// jsdom supplies the Chrome panel DOM with scripts inactive. Startup reads
// browser storage without querying layout, so this test uses no layout stubs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { globals, panelClock, panelDom, settle, storageChangeEvent } from '../../fixtures/panel-dom.mjs';

test('the Chrome panel restores the selected tab using the browser namespace when both APIs exist', async (t) => {
  const { window, document, node, text } = await panelDom(t, 'chrome');
  const clock = panelClock(t);
  const browserGet = t.mock.fn(async () => ({ ainsepSidebarTab: 'chat' }));
  const chromeGet = t.mock.fn(async () => ({}));
  const sessionGet = t.mock.fn(async () => ({}));
  globals(t, {
    window,
    document,
    browser: {
      runtime: {},
      storage: { onChanged: storageChangeEvent(), local: { get: browserGet }, session: { get: sessionGet } },
    },
    chrome: { runtime: {}, storage: { onChanged: storageChangeEvent(), local: { get: chromeGet } } },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setRefreshInterval,
  });
  await import('../../../src/chrome/panel.js?browser-api');
  await settle();
  assert.deepEqual(browserGet.mock.calls[0].arguments, ['ainsepSidebarTab']);
  assert.equal(chromeGet.mock.callCount(), 0, 'The Chrome alias is unused when browser is available');
  assert.equal(sessionGet.mock.callCount(), 0, 'Disabled Chat does not fetch credentials');
  assert.equal(node('pane-chat').hidden, false);
  assert.equal(node('prompt').disabled, true);
  assert.match(text('agents-empty'), /signed-in browser/u);
});
