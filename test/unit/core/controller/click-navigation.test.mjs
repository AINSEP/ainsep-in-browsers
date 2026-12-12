import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clickReceipt,
  noticeClickNavigation,
  watchClickNavigation,
} from '../../../../src/core/controller/click-navigation.js';

const click = { tabId: 5, action: 'click', role: 'link' };
const original = { dispatched: true, observed: 'No immediate page change was observed.' };

function fixture(t) {
  return {
    clickNavigations: new Map(),
    setTimer: t.mock.fn(() => 1),
    clearTimer: t.mock.fn(),
  };
}

test('a link watch catches only web commits for that tab and finishes the click receipt', async (t) => {
  const context = fixture(t);
  const navigation = watchClickNavigation(context, click, new AbortController().signal);
  assert.equal(
    context.setTimer.mock.callCount(),
    0,
    'watch registration does not spend the post-dispatch grace period',
  );
  const pending = clickReceipt(original, navigation);
  assert.equal(context.setTimer.mock.calls[0].arguments[1], 500, 'wait briefly after dispatch for the commit');
  noticeClickNavigation(context.clickNavigations, 6, 'https://fixture.test/other-tab');
  noticeClickNavigation(context.clickNavigations, 5, 'about:blank');
  assert.equal(context.clickNavigations.size, 1);
  noticeClickNavigation(context.clickNavigations, 5, 'https://fixture.test/new');
  assert.deepEqual(await pending, {
    dispatched: true,
    observed: 'Navigation committed after the click.',
    navigated: true,
    url: 'https://fixture.test/new',
  });
  assert.equal(context.clickNavigations.size, 0);
  const replacement = watchClickNavigation(context, click);
  const nextReceipt = clickReceipt(original, replacement);
  navigation.close();
  assert.equal(context.clearTimer.mock.callCount(), 1, 'closing twice does not clear the new watcher timer');
  assert.deepEqual(context.clearTimer.mock.calls[0].arguments, [1]);
  noticeClickNavigation(context.clickNavigations, 5, 'https://fixture.test/later');
  assert.deepEqual(await nextReceipt, {
    dispatched: true,
    observed: 'Navigation committed after the click.',
    navigated: true,
    url: 'https://fixture.test/later',
  });
});

test('unrelated controls, dialog receipts, unsuccessful dispatch and expired link watches stay unchanged', async (t) => {
  const context = fixture(t);
  assert.equal(watchClickNavigation(context, { ...click, action: 'hover' }), undefined);
  assert.equal(watchClickNavigation(context, { ...click, role: 'button' }), undefined);
  assert.equal(await clickReceipt(original), original);
  const navigation = watchClickNavigation(context, click);
  const dialog = { requiresDialog: true };
  const notSent = { dispatched: false };
  assert.equal(await clickReceipt(dialog, navigation), dialog);
  assert.equal(await clickReceipt(notSent, navigation), notSent);
  assert.equal(context.setTimer.mock.callCount(), 0, 'ineligible receipts never wait for a commit');
  const pending = clickReceipt(original, navigation);
  context.setTimer.mock.calls[0].arguments[0]();
  assert.equal(await pending, original);
  assert.equal(context.clickNavigations.size, 0, 'expiry removes the watcher');
});

test('abort removes the link watcher without rewriting the click receipt', async (t) => {
  const context = fixture(t);
  const stop = new AbortController();
  const navigation = watchClickNavigation(context, click, stop.signal);
  stop.abort();
  assert.equal(await clickReceipt(original, navigation), original);
  assert.equal(context.clickNavigations.size, 0);
});
