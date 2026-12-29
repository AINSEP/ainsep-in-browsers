import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';

// The fill waits a minute for a busy page, so this leaves room for that wait and its reply.
const unobservedLimitMs = 75_000;

async function watchedFill(session, tabId) {
  const { mcp, page } = session;
  const fields = [
    { label: 'Before dialog', value: 'saved' },
    { label: 'Watched', value: 'first' },
    { label: 'After dialog', value: 'untouched' },
  ];
  try {
    await assertOutcome(
      mcp,
      {
        name: 'browser_form_fill',
        args: { tabId, fields },
        raw: true,
        meta: { progressToken: 'dialog-fill' },
      },
      ({ structuredContent: receipt }) => {
        assert.equal(receipt.complete, false);
        assert.equal(receipt.requiresDialog, true, 'The watched dialog did not interrupt the form fill.');
        assert.deepEqual(
          receipt.entries.map(({ dispatched }) => dispatched),
          [true, 'unknown'],
          'The interrupted field did not report uncertain delivery.',
        );
      },
    );
    const { dialog } = await mcp.call('browser_dialog', { tabId, action: 'status' });
    assert.equal(dialog.message, 'Fixture fill dialog');
    await mcp.call('browser_dialog', { tabId, action: 'accept' });
    await session.waitFor(
      () => session.page.evaluate("document.querySelector('#watched-outcome').textContent === 'Confirm: true'"),
      'the watched field dialog outcome',
    );
    assert.equal(await page.evaluate("document.querySelector('#before-dialog').value"), 'saved');
    assert.equal(await page.evaluate("document.querySelector('#after-dialog').value"), '');
  } finally {
    await mcp.call('browser_dialog', { tabId, action: 'stop' });
  }
}

async function unobservedFill(session, tabId) {
  const { mcp } = session;
  const call = { name: 'browser_form_fill', args: { tabId, fields: [{ label: 'Unwatched', value: 'second' }] } };
  let timer;
  try {
    await Promise.race([
      // The wait is as long as the client's read timeout, which progress notifications refresh.
      assertOutcome(mcp, { ...call, raw: true, meta: { progressToken: 'unobserved-fill' } }, (result) => {
        const receipt = result.structuredContent;
        assert.equal(receipt.tabId, tabId);
        assert.equal(receipt.complete, false, 'The blocked write reported completion.');
        assert.equal(receipt.dispatched, 'unknown', 'The blocked write did not report uncertain delivery.');
        assert.equal(receipt.entries[0].dispatched, 'unknown');
        assert.deepEqual(receipt.entries[0].errorDetails, { code: 'TIMEOUT', retryable: false });
      }),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`The unobserved form fill did not return in ${unobservedLimitMs} ms.`)),
          unobservedLimitMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  // Focusing claims the tab exclusively, so it fails if the blocked write kept its claim.
  await assertOutcome(mcp, { name: 'browser_tab', args: { tabId, action: 'focus' } }, (receipt) => {
    assert.deepEqual(receipt, { tabId, focused: true }, 'The tab claim was not freed after the blocked write.');
  });
}

async function run(scenario) {
  const { tabId, page } = await scenario.openFixture('/form-dialog');
  const session = { ...scenario, page };
  if (session.browser === 'chrome') await watchedFill(session, tabId);
  // Leave the unobserved dialog open for browser teardown to discard.
  await unobservedFill(session, tabId);
}

export const formFillDialog = {
  id: 'form-fill-dialog',
  title: 'Bound a form fill blocked by a JavaScript dialog and free the tab',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  keepsDialogs: true,
  run,
};
