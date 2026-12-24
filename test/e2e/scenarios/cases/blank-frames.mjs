import assert from 'node:assert/strict';
import { assertOutcome, elementRef, waitForPage } from './helpers.mjs';

async function run(session) {
  const { mcp, fixture, waitFor } = session;
  const { tabId, page } = await session.openFixture();
  const url = fixture.url('/blank-frames');
  await mcp.call('browser_navigate', { tabId, url });
  await waitForPage({ page, waitFor }, url);
  const inFrame = (id, expression) =>
    page.evaluate(
      `document.querySelector('#${id}').contentDocument.querySelector('${expression.selector}')${expression.read}`,
    );

  const { frames } = await mcp.call('browser_snapshot', { tabId });
  const withControl = (label) => frames.find(({ elements }) => elements.some((element) => element.label === label));
  const form = withControl('Written name');
  assert.equal(form?.url, 'about:srcdoc', JSON.stringify(frames));
  const text = 'Typed into a written frame';
  const typing = { name: 'browser_type', args: { tabId, ref: elementRef(form, 'Written name'), text } };
  await assertOutcome(mcp, typing, (receipt) => assert.equal(receipt.verified, true, JSON.stringify(receipt)));
  assert.equal(await inFrame('written', { selector: '#name', read: '.value' }), text);
  const { tree } = await mcp.call('browser_read_page', { tabId, frameId: form.frameId });
  assert.match(JSON.stringify(tree), /Send written form/);
  await mcp.call('browser_click', { tabId, selector: 'button[onclick*="Form sent"]' });
  await waitFor(
    async () => (await inFrame('written', { selector: 'button', read: '.textContent' })) === 'Form sent',
    'the written frame to record the click',
  );

  const ref = elementRef(withControl('Frame editor'), 'Frame editor');
  await mcp.call('browser_click', { tabId, ref, gesture: 'click' });
  await mcp.call('browser_keyboard', { tabId, text: 'Typed in place' });
  assert.match(await inFrame('editor', { selector: 'body', read: '.textContent' }), /Typed in place/);

  const sandboxed = elementRef(withControl('Ask the sandbox'), 'Ask the sandbox');
  await mcp.call('browser_click', { tabId, ref: sandboxed });
  const answered = await mcp.call('browser_wait', { tabId, query: 'Sandbox answered', timeoutMs: 5000 });
  assert.equal(answered.conditionMet, true, 'The sandboxed frame did not record the click.');
}

export const blankFrames = {
  id: 'blank-frames',
  title: 'Read and act in frames that the page writes itself',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
