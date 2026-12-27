import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { controllerFixture, origin, tabId } from './fixture.mjs';

const refused = 'Frame with ID 0 is showing error page';
const failure = {
  message:
    'The page could not be loaded (net::ERR_NAME_NOT_RESOLVED). Check the address, or try again with browser_history reload.',
  failure: { code: 'NAVIGATION_CHANGED', retryable: false },
};

async function failedPage(t, ports = {}) {
  const env = await controllerFixture(
    t,
    {
      ...ports,
      browser: {
        runInPage: async () => {
          throw new Error(refused);
        },
        navigate: t.mock.fn(async () => {}),
        reload: t.mock.fn(async () => {}),
      },
    },
    { reviewActions: false },
  );
  const documentId = env.root.documentId;
  env.controller.pageLoadFailed({ tabId, documentId, reason: 'net::ERR_NAME_NOT_RESOLVED' });
  return env;
}

test('page tools explain a failed load instead of the browser refusal', async (t) => {
  const { call, controller, root } = await failedPage(t);
  await assert.rejects(call('browser_snapshot'), failure);
  await assert.rejects(call('browser_page_metrics'), failure);
  await assert.rejects(call('browser_wait', { query: 'Ready' }), failure);
  controller.pageLoadFailed({ tabId, documentId: 'older-page', reason: 'net::ERR_FAILED' });
  await assert.rejects(call('browser_snapshot'), { message: refused }, 'another document did not fail to load');
  controller.pageLoadFailed({ tabId, documentId: root.documentId, reason: 'net::ERR_NAME_NOT_RESOLVED' });
  controller.tabClosed(tabId + 1);
  await assert.rejects(call('browser_snapshot'), failure, 'closing another tab keeps this failure');
});

test('document waits report a failed load instead of a match or a timeout', async (t) => {
  const { call } = await failedPage(t);
  await assert.rejects(call('browser_wait', { until: 'navigation_committed' }), failure);
  await assert.rejects(call('browser_wait', { until: 'url_matches', url: `${origin}/start` }), failure);
  const changed = await call('browser_wait', { until: 'url_changed', url: `${origin}/other` });
  assert.equal(changed.conditionMet, true, 'the other waits do not read the page');
});

test('a new navigation or reload from a failed page starts afresh', async (t) => {
  const { browser, call, controller, root } = await failedPage(t);
  await assert.rejects(call('browser_navigate', { url: 'chrome://settings' }), {
    message: 'Navigation needs a page the browser allows.',
  });
  assert.equal((await call('browser_navigate', { url: `${origin}/next` })).dispatched, true);
  await assert.rejects(call('browser_snapshot'), { message: refused }, 'the earlier failure is stale');
  controller.pageLoadFailed({ tabId, documentId: root.documentId, reason: 'net::ERR_NAME_NOT_RESOLVED' });
  assert.equal((await call('browser_history', { direction: 'reload' })).dispatched, true);
  assert.equal(browser.reload.mock.callCount(), 1);
  await assert.rejects(call('browser_snapshot'), { message: refused });
});

test('failures that are not about reading the page keep their own message', async (t) => {
  const { browser, call, controller, root } = await failedPage(t);
  await assert.rejects(call('browser_wait', { until: 'download_complete', downloadId: 4 }), /Use a downloadId/);

  browser.frames = async () => null;
  browser.runInPage = async () => assert.fail('No document is available.');
  await assert.rejects(call('browser_page_metrics'), /The page is still changing/);

  let lookups = 0;
  browser.frames = async () => {
    // The page scope reads the frames twice before the tool runs, and the third read looks for the error page.
    if (++lookups > 2) throw new Error('No tab with that ID.');
    return [root];
  };
  browser.runInPage = async () => {
    throw new Error(refused);
  };
  await assert.rejects(call('browser_page_metrics'), { message: refused });

  browser.frames = async () => [root];
  browser.runInPage = async () => {
    controller.tabClosed(tabId);
    throw new Error(refused);
  };
  await assert.rejects(call('browser_page_metrics'), { message: refused });
});

test('a cancelled call keeps its cancellation reason on a failed page', async (t) => {
  const { browser, call } = await failedPage(t);
  const pending = Promise.withResolvers();
  browser.runInPage = () => pending.promise;
  const abort = new AbortController();
  const reading = call('browser_page_metrics', {}, abort.signal);
  await setImmediate();
  abort.abort();
  pending.reject(new Error('The call was cancelled.'));
  await assert.rejects(reading, { message: 'The call was cancelled.' });
});
