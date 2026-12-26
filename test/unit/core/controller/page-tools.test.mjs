import assert from 'node:assert/strict';
import test from 'node:test';
import { controllerFixture, origin, tabId } from './fixture.mjs';

test('page text reads the main document without approval and rejects a page that changed during the read', async (t) => {
  const reads = [];
  const page = { title: 'Fixture', source: 'main', text: 'Body', offset: 0, totalChars: 4, truncated: false };
  const { browser, state, root, call, panel } = await controllerFixture(t, {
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
  assert.deepEqual(panel().approvals, [], 'a read asks for no approval');

  const replaced = { ...root, documentId: 'replacement' };
  browser.pageText = async () => {
    state.frames = [replaced];
    return page;
  };
  await assert.rejects(call('browser_page_text'), /page or session changed/, 'discard text from a replaced document');
});

test('window resize asks for approval, honors a decline, and returns the size the browser reports', async (t) => {
  const resizeWindow = t.mock.fn(async () => ({ width: 1280, height: 790 }));
  const { call, approve, panel } = await controllerFixture(t, { browser: { resizeWindow } });

  const declined = assert.rejects(
    call('browser_resize', { width: 1280, height: 800 }),
    /Window resize declined or cancelled/,
  );
  const review = await approve(false);
  assert.equal(review.description, 'Resize the browser window to 1280×800');
  assert.equal(review.origin, origin);
  await declined;
  assert.equal(resizeWindow.mock.callCount(), 0, 'never resize without approval');

  const resized = call('browser_resize', { width: 1280, height: 800 });
  await approve();
  assert.deepEqual(await resized, { tabId, window: { width: 1280, height: 790 } });
  assert.deepEqual(resizeWindow.mock.calls[0].arguments, [tabId, { width: 1280, height: 800 }]);
  assert.deepEqual(panel().activity[0].copy, { key: 'activityResized', values: {} });
  assert.equal(panel().activity[0].site, 'fixture.test');
});
