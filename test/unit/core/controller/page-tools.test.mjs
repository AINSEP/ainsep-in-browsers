import assert from 'node:assert/strict';
import test from 'node:test';
import { controllerFixture, origin, tabId } from './fixture.mjs';

test('page text reads the main document and rejects a page that changed during the read', async (t) => {
  const reads = [];
  const page = { title: 'Fixture', source: 'main', text: 'Body', offset: 0, totalChars: 4, truncated: false };
  const { browser, state, root, call } = await controllerFixture(t, {
    browser: {
      async pageText(id, documentId, operation) {
        reads.push({ id, documentId, operation });
        return page;
      },
    },
  });
  assert.deepEqual(await call('browser_page_text', { offset: 10, maxChars: 1000 }), {
    tabId,
    ...page,
    untrustedPageContent: true,
  });
  assert.deepEqual(reads, [
    { id: tabId, documentId: root.documentId, operation: { origin, offset: 10, maxChars: 1000 } },
  ]);

  const replaced = { ...root, documentId: 'replacement' };
  browser.pageText = async () => {
    state.frames = [replaced];
    return page;
  };
  await assert.rejects(call('browser_page_text'), /page or session changed/, 'discard text from a replaced document');
});

test('window resize returns the size the browser reports', async (t) => {
  const resizeWindow = t.mock.fn(async () => ({ width: 1280, height: 790 }));
  const { call, panel } = await controllerFixture(t, { browser: { resizeWindow } });

  const resized = await call('browser_resize', { width: 1280, height: 800 });
  assert.deepEqual(resized, { tabId, window: { width: 1280, height: 790 } });
  assert.deepEqual(resizeWindow.mock.calls[0].arguments, [tabId, { width: 1280, height: 800 }]);
  assert.deepEqual(panel().activity[0].copy, { key: 'activityResized', values: {} });
  assert.equal(panel().activity[0].site, 'fixture.test');
});
