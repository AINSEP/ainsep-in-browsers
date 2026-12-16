import assert from 'node:assert/strict';
import { assertOutcome, elementRef, mainFrame } from './helpers.mjs';

async function formInput({ mcp, page, tabId }, frame) {
  const ref = (label) => elementRef(frame, label);
  await assertOutcome(
    mcp,
    { name: 'browser_select', args: { tabId, ref: ref('Delivery'), label: 'Express' } },
    async () => assert.equal(await page.evaluate("document.querySelector('select').value"), 'fast'),
  );
  await assertOutcome(
    mcp,
    { name: 'browser_check', args: { tabId, ref: ref('Updates'), checked: true } },
    async ({ checked }) => {
      assert.equal(checked, true);
      assert.equal(await page.evaluate("document.querySelector('#updates').checked"), true);
    },
  );
  const condition = 'text_present';
  await assertOutcome(
    mcp,
    { name: 'browser_verify', args: { tabId, condition, query: 'Fixture input controls' } },
    (result) => assert.deepEqual(result, { tabId, condition, conditionMet: true }),
  );
}

async function keys({ mcp, page, tabId }, frame) {
  const ref = elementRef(frame, 'Dispatch key');
  await assertOutcome(mcp, { name: 'browser_press', args: { tabId, ref, key: 'Enter' } }, async ({ dispatched }) => {
    assert.equal(dispatched, true);
    assert.equal(await page.evaluate("document.querySelector('#pressed').value"), 'Enter');
  });
  await page.evaluate("void document.querySelector('#entry').focus()");
  const text = 'Keyboard fixture';
  await assertOutcome(mcp, { name: 'browser_keyboard', args: { tabId, text } }, async () =>
    assert.equal(await page.evaluate("document.querySelector('#entry').value"), text),
  );
}

async function pointer({ mcp, page, tabId, waitFor }, frame) {
  const point = await page.evaluate(`(() => {
    const { x, y, width, height } = document.querySelector('#target').getBoundingClientRect();
    return { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
  })()`);
  const count = () => page.evaluate("Number(document.querySelector('#clicks').value)");
  await assertOutcome(mcp, { name: 'browser_mouse', args: { tabId, action: 'click', point } }, async () =>
    assert.equal(await count(), 1),
  );
  const { screenshotId } = await mcp.call('browser_screenshot', { tabId });
  assert.ok(screenshotId, 'The foreground fixture should support screenshot pointer input.');
  await assertOutcome(
    mcp,
    { name: 'browser_pointer', args: { tabId, screenshotId, gesture: 'click', point } },
    async () => assert.equal(await count(), 2),
  );
  const ref = elementRef(frame, 'Drag source');
  const targetRef = elementRef(frame, 'Drop target');
  await assertOutcome(mcp, { name: 'browser_drag', args: { tabId, ref, targetRef } }, async () => {
    await waitFor(
      () => page.evaluate("document.querySelector('#dropped').value === 'fixture card'"),
      'the fixture drop',
    );
    assert.equal(await page.evaluate("document.querySelector('#dropped').value"), 'fixture card');
  });
}

export const coverageInput = {
  id: 'coverage-input',
  title: 'Exercise form, keyboard, coordinate and drag input against fixture controls',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run(session) {
    const { tabId, page } = await session.openFixture('/tool-input');
    await session.mcp.call('browser_tab', { tabId, action: 'focus' });
    const fixture = { ...session, tabId, page };
    const frame = await mainFrame(session, tabId);
    await formInput(fixture, frame);
    await keys(fixture, frame);
    await pointer(fixture, frame);
  },
};
