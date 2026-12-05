// jsdom supplies the Chrome panel DOM with scripts inactive. Startup reads
// browser storage without querying layout, so this test uses no layout stubs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { globals, panelClock, panelDom, settle } from '../../fixtures/panel-dom.mjs';

test('the Chrome panel uses the browser namespace when both APIs exist', async (t) => {
  const { window, document, text } = await panelDom(t, 'chrome');
  const clock = panelClock(t);
  const savedModel = { provider: 'anthropic', endpoint: '', model: 'fixture-model', key: '' };
  const browserGet = t.mock.fn(async () => ({ ainsepModel: savedModel }));
  const chromeGet = t.mock.fn(async () => ({}));
  globals(t, {
    window,
    document,
    browser: { runtime: {}, storage: { session: { get: browserGet } } },
    chrome: { runtime: {}, storage: { session: { get: chromeGet } } },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setRefreshInterval,
  });
  await import('../../../src/chrome/panel.js?browser-api');
  await settle();
  assert.deepEqual(browserGet.mock.calls[0].arguments, ['ainsepModel'], 'The browser API reads saved model settings');
  assert.equal(chromeGet.mock.callCount(), 0, 'The Chrome alias is unused when browser is available');
  assert.equal(
    text('model-label'),
    'Anthropic · fixture-model · Default effort',
    'The entry renders the restored settings',
  );
});
