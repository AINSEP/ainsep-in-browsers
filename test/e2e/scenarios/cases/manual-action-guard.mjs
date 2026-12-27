import assert from 'node:assert/strict';
import { assertToolError, elementRef, mainFrame } from './helpers.mjs';

function paymentState(page) {
  return page.evaluate(`(() => {
    const values = ['card', 'expiry', 'cvc'].map(id => document.getElementById(id).value);
    return { values, outcome: document.querySelector('#payment').textContent };
  })()`);
}

// The scenario answers the card itself, as the person would in the sidebar.
async function clickWithCard({ mcp, panel, waitFor }, args, answer) {
  const click = mcp.callRaw('browser_click', args);
  const button = `document.querySelector('#reviews .actions button:${answer}')`;
  await waitFor(() => panel.evaluate(`Boolean(${button})`), 'the approval card');
  await panel.evaluate(`${button}.click()`);
  const result = await click.catch(async (error) => {
    const cards = await panel.evaluate("document.querySelector('#reviews').textContent");
    throw new Error(`${error.message} Cards after answering ${answer}: ${cards}`);
  });
  // A card that is still on screen would be taken for the next one.
  await waitFor(() => panel.evaluate(`!(${button})`), 'the answered card to close');
  return result;
}

async function verifyPaymentGuards(session, tabId) {
  const frame = await mainFrame(session, tabId);
  const ref = elementRef(frame, 'Review total');
  const before = { values: ['', '', ''], outcome: 'Waiting' };
  assert.deepEqual(await paymentState(session.page), before, 'The payment fixture was already modified.');
  // The accessible name is innocuous, so the guard must read the visible caption to ask about this button.
  const declined = await clickWithCard(session, { tabId, ref }, 'last-child');
  assertToolError(declined, 'The person declined this action, or Stop, pause or release cancelled it.');
  assert.deepEqual(await paymentState(session.page), before, 'A declined payment click changed the page.');

  const fields = frame.elements.filter(({ manual, label }) => manual && label === 'Sensitive field');
  assert.equal(fields.length, 3, 'Expected the card number, expiry, and CVC to be marked sensitive.');
  const type = await session.mcp.callRaw('browser_type', { tabId, ref: fields[0].ref, text: '0000000000000000' });
  assertToolError(type, 'Complete this sensitive action manually.');
  assert.deepEqual(await paymentState(session.page), before, 'Guarded card entry changed the payment fixture.');

  // The fixture only writes its own output element, so approving spends nothing.
  const approved = await clickWithCard(session, { tabId, ref }, 'first-child');
  assert.notEqual(approved.isError, true, approved.content?.[0]?.text);
  assert.equal((await paymentState(session.page)).outcome, 'Payment button clicked');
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
  title: 'Ask before payment actions and request a manual handoff',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
