import assert from 'node:assert/strict';
import { assertToolError, elementRef, mainFrame } from './helpers.mjs';

function paymentState(page) {
  return page.evaluate(`(() => {
    const values = ['card', 'expiry', 'cvc'].map(id => document.getElementById(id).value);
    return { values, outcome: document.querySelector('#payment').textContent };
  })()`);
}

async function verifyPaymentGuards(session, tabId) {
  const frame = await mainFrame(session, tabId);
  const ref = elementRef(frame, 'Review total');
  const before = { values: ['', '', ''], outcome: 'Waiting' };
  assert.deepEqual(await paymentState(session.page), before, 'The payment fixture was already modified.');
  // The accessible name is innocuous, so the guard must read the visible caption to block this button.
  const click = await session.mcp.callRaw('browser_click', { tabId, ref });
  assertToolError(click, 'Complete this action manually.');
  assert.deepEqual(await paymentState(session.page), before, 'A guarded payment click changed the page.');

  const fields = frame.elements.filter(({ manual, label }) => manual && label === 'Sensitive field');
  assert.equal(fields.length, 3, 'Expected the card number, expiry, and CVC to be marked sensitive.');
  const type = await session.mcp.callRaw('browser_type', { tabId, ref: fields[0].ref, text: '0000000000000000' });
  assertToolError(type, 'Complete this sensitive action manually.');
  assert.deepEqual(await paymentState(session.page), before, 'Guarded card entry changed the payment fixture.');
}

async function run(scenario) {
  const { tabId, page } = await scenario.openFixture('/payment');
  const session = { ...scenario, page };
  await verifyPaymentGuards(session, tabId);
  const handoff = await session.mcp.call('browser_handoff', { tabId, action: 'request', reason: 'payment' });
  assert.deepEqual(
    handoff,
    {
      tabId,
      status: 'waiting_for_user',
      next: 'Ask the user to complete the step and click Continue in the sidebar. Call browser_handoff with action wait.',
    },
    'The payment handoff did not return the documented status and next step.',
  );
  const status = await session.mcp.call('browser_handoff', { tabId, action: 'status' });
  assert.deepEqual(status, { tabId, status: 'waiting_for_user' }, 'The payment handoff was not pending.');
}

export const manualActionGuard = {
  id: 'manual-action-guard',
  title: 'Guard payment actions and request a manual handoff',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
