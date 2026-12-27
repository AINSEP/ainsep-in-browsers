import assert from 'node:assert/strict';
import { assertToolError, clickWithCard, elementRef, waitForPage } from './helpers.mjs';

async function readCheckout({ mcp }, tabId) {
  const { frames, skippedFrames } = await mcp.call('browser_snapshot', { tabId });
  assert.equal(skippedFrames, 0, 'The snapshot skipped the sandboxed frame.');
  const top = frames.find(({ frameId }) => frameId === 0);
  assert.equal(top.omitted, true, 'The top page should be larger than one read of it.');
  const card = frames.find(({ url }) => url.endsWith('/sandboxed-card'));
  assert.ok(card, `The sandboxed frame is missing: ${frames.map(({ url }) => url).join()}`);
  return card;
}

async function findPayButton({ mcp }, tabId, frameId) {
  const { matches } = await mcp.call('browser_find', { tabId, query: 'Pay now' });
  assert.ok(
    matches.some((match) => match.frameId === frameId && match.label === 'Pay now'),
    `The search missed the button in the sandboxed frame: ${JSON.stringify(matches.slice(0, 3))}`,
  );
}

async function payInFrame(session, { tabId, page, card }) {
  const { mcp, waitFor } = session;
  const note = { tabId, ref: elementRef(card, 'Delivery note'), text: 'Leave at the door' };
  const typed = await mcp.call('browser_type', note);
  assert.equal(typed.verified, true, JSON.stringify(typed));
  const number = card.elements.find(({ manual }) => manual);
  assert.ok(number, 'The card number field was not marked sensitive.');
  const refused = await mcp.callRaw('browser_type', { tabId, ref: number.ref, text: '0000000000000000' });
  assertToolError(refused, 'Complete this sensitive action manually.');
  const paid = await clickWithCard(session, { tabId, ref: elementRef(card, 'Pay now') }, 'first-child');
  assert.notEqual(paid.isError, true, paid.content?.[0]?.text);
  await waitFor(
    async () => (await page.evaluate("document.querySelector('#saved').textContent")) === `Paid: ${note.text}`,
    'the sandboxed frame to report the payment click',
  );
}

async function run(session) {
  const { mcp, fixture, waitFor } = session;
  const { tabId, page } = await session.openFixture();
  const url = fixture.otherUrl('/sandboxed-checkout');
  await mcp.call('browser_navigate', { tabId, url });
  await waitForPage({ page, waitFor }, url);
  const card = await readCheckout(session, tabId);
  await findPayButton(session, tabId, card.frameId);
  await payInFrame(session, { tabId, page, card });
}

export const sandboxedCard = {
  id: 'sandboxed-card',
  title: 'Act on a card form in a sandboxed frame of another site below a large page',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
