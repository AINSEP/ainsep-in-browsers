import assert from 'node:assert/strict';
import test from 'node:test';
import {
  activatesControl,
  clickReceipt,
  noticeClickNavigation,
  noticePopupOpened,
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

test('a click watch catches only web commits for that tab and finishes the click receipt', async (t) => {
  const context = fixture(t);
  const navigation = watchClickNavigation(context, click, new AbortController().signal);
  assert.equal(
    context.setTimer.mock.callCount(),
    0,
    'watch registration does not spend the post-dispatch grace period',
  );
  const pending = clickReceipt(original, navigation);
  assert.equal(context.setTimer.mock.calls[0].arguments[1], 500, 'wait briefly after dispatch for the commit');
  noticeClickNavigation(context.clickNavigations, 6, { url: 'https://fixture.test/other-tab' });
  noticeClickNavigation(context.clickNavigations, 5, { url: 'chrome://newtab/' });
  assert.equal(context.clickNavigations.size, 1);
  noticeClickNavigation(context.clickNavigations, 5, { url: 'https://fixture.test/new' });
  assert.deepEqual(await pending, {
    dispatched: true,
    observed: 'Navigation committed after the action.',
    navigated: true,
    url: 'https://fixture.test/new',
  });
  assert.equal(context.clickNavigations.size, 0);
  assert.deepEqual(
    await navigation.wait(),
    { url: 'https://fixture.test/new', committed: true },
    'a finished watch does not start another timer',
  );
  const replacement = watchClickNavigation(context, click);
  const nextReceipt = clickReceipt(original, replacement);
  navigation.close();
  assert.equal(context.clearTimer.mock.callCount(), 1, 'closing twice does not clear the new watcher timer');
  assert.deepEqual(context.clearTimer.mock.calls[0].arguments, [1]);
  noticeClickNavigation(context.clickNavigations, 5, { url: 'https://fixture.test/later' });
  assert.deepEqual(await nextReceipt, {
    dispatched: true,
    observed: 'Navigation committed after the action.',
    navigated: true,
    url: 'https://fixture.test/later',
  });
});

test('unrelated actions, dialog receipts, unsuccessful dispatch and expired watches stay unchanged', async (t) => {
  const context = fixture(t);
  assert.equal(watchClickNavigation(context, { ...click, action: 'hover' }), undefined);
  assert.equal(watchClickNavigation(context, { ...click, action: 'type' }), undefined);
  assert.equal(watchClickNavigation(context, { ...click, action: 'right' }), undefined);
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

test('a child tab opened by the watched tab completes the receipt with its ID', async (t) => {
  const context = fixture(t);
  const navigation = watchClickNavigation(context, click);
  const pending = clickReceipt(original, navigation);
  noticePopupOpened(context.clickNavigations, 6, 9);
  assert.equal(context.clickNavigations.size, 1, 'ignore a child opened by another tab');
  noticePopupOpened(context.clickNavigations, 5, 9);
  assert.deepEqual(await pending, {
    dispatched: true,
    childTabId: 9,
    openerTabId: 5,
    observed: 'The page opened a child tab. Check browser_tab with list_popups for its share status.',
  });
  assert.equal(context.clickNavigations.size, 0);
});

test('only links and controls with a destination wait the full commit window', async (t) => {
  const destination = 'https://fixture.test/report';
  for (const [control, windowMs] of [
    [{ role: 'link' }, 500],
    [{ role: 'button', destination }, 500],
    [{ role: 'button' }, 300],
  ]) {
    const context = fixture(t);
    const navigation = watchClickNavigation(context, { ...click, ...control });
    const pending = clickReceipt(original, navigation);
    assert.equal(context.setTimer.mock.calls[0].arguments[1], windowMs, JSON.stringify(control));
    navigation.close();
    assert.equal(await pending, original);
  }
});

test('clicks, double-clicks and activation keys are watched, and other keys return at once', () => {
  for (const action of ['click', 'double']) assert.equal(activatesControl({ action }), true, action);
  for (const key of ['Enter', 'Space']) assert.equal(activatesControl({ action: 'press', key }), true, key);
  for (const key of ['Tab', 'Escape', 'ArrowDown'])
    assert.equal(activatesControl({ action: 'press', key }), false, key);
  for (const action of ['right', 'hover', 'type', 'check']) assert.equal(activatesControl({ action }), false, action);
});

test('a press watches for commits and an absent child leaves the receipt unchanged', async (t) => {
  const context = fixture(t);
  noticePopupOpened(context.clickNavigations, 5, 9);
  const navigation = watchClickNavigation(context, { ...click, action: 'press', key: 'Enter' });
  assert.ok(navigation, 'press can submit a form or activate a child');
  const pending = clickReceipt(original, navigation);
  context.setTimer.mock.calls[0].arguments[0]();
  assert.equal(await pending, original, 'a blocked popup never claims a child');
});

test('abort removes the watcher without rewriting the receipt', async (t) => {
  const context = fixture(t);
  const stop = new AbortController();
  const navigation = watchClickNavigation(context, click, stop.signal);
  stop.abort();
  assert.equal(await clickReceipt(original, navigation), original);
  assert.equal(context.clickNavigations.size, 0);
});
