import assert from 'node:assert/strict';
import test from 'node:test';
import { BrowserToolError, toolFailures } from '../../../../src/protocol/errors.js';
import { controllerFixture, origin, ref, tabId } from './fixture.mjs';

test('common controller failures preserve messages and supply recovery metadata', async (t) => {
  const { browser, call, controller, tab, root, state } = await controllerFixture(t);
  await assert.rejects(call('browser_element', { ref }), {
    message: 'Stale or unknown element reference. Take a fresh snapshot.',
    failure: { code: 'STALE_REF', retryable: true },
  });
  await assert.rejects(call('browser_snapshot', { tabId: tabId + 1 }), {
    message: 'This tab is not shared with your session.',
    failure: { code: 'NO_ACCESS', retryable: false },
  });
  const changed = origin + '/destination';
  tab.url = changed;
  await assert.rejects(call('browser_snapshot'), {
    message: 'The page is still changing. Try a new snapshot.',
    failure: { code: 'NAVIGATION_CHANGED', retryable: false },
  });
  state.frames = [{ ...root, url: changed }];
  browser.runInPage = async () => {
    controller.tabClosed(tabId);
    return { title: 'Closed page', elements: [] };
  };
  await assert.rejects(call('browser_snapshot'), {
    message: 'The page changed during the snapshot.',
    failure: { code: 'TAB_CLOSED', retryable: false },
  });
});

test('page adapter ref errors keep their type and gain retry guidance', async (t) => {
  const { browser, call } = await controllerFixture(t);
  await call('browser_snapshot');
  browser.runInPage = async () => {
    const error = new Error('The element is no longer visible. Take a fresh snapshot.');
    error.name = 'PageOperationError';
    throw error;
  };
  await assert.rejects(call('browser_click', { ref }), {
    name: 'PageOperationError',
    message: 'The element is no longer visible. Take a fresh snapshot.',
    failure: { code: 'STALE_REF', retryable: true },
  });
  browser.runInPage = async () => {
    throw new BrowserToolError('The page changed. Take a fresh snapshot.', toolFailures.navigation);
  };
  await assert.rejects(call('browser_click', { ref }), {
    message: 'The page changed. Take a fresh snapshot.',
    failure: { code: 'NAVIGATION_CHANGED', retryable: false },
  });
});
