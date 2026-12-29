import assert from 'node:assert/strict';
import { assertOutcome, assertToolError, elementRef, mainFrame } from './helpers.mjs';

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
  // Typing must work straight after an ordinary click, without the page moving focus itself.
  await mcp.call('browser_click', { tabId, selector: '#entry' });
  const text = 'Keyboard fixture';
  await assertOutcome(mcp, { name: 'browser_keyboard', args: { tabId, text } }, async () =>
    assert.equal(await page.evaluate("document.querySelector('#entry').value"), text),
  );
}

async function editingKeys({ mcp, page, tabId, browser }, frame) {
  const ref = elementRef(frame, 'Text entry');
  const press = (key) => mcp.call('browser_press', { tabId, ref, key, native: true });
  await page.evaluate(`void (() => {
    const entry = document.querySelector('#entry');
    entry.value = 'abc';
    entry.focus();
    entry.setSelectionRange(1, 1);
  })()`);
  const backspace = await press('Backspace');
  assert.equal(backspace.dispatched, true);
  if (browser === 'firefox') assert.equal(backspace.trusted, false);
  assert.equal(await fieldValue(page, '#entry'), 'bc');
  await press('Delete');
  assert.equal(await fieldValue(page, '#entry'), 'c');
  await press('Tab');
  assert.equal(await page.evaluate('document.activeElement.id'), 'autocomplete');
}

const fieldValue = (page, selector) => page.evaluate(`document.querySelector('${selector}').value`);
const entryCaret = (page) =>
  page.evaluate(
    "(() => { const el = document.querySelector('#autocomplete'); return [el.selectionStart, el.selectionEnd]; })()",
  );

async function pacedEntry({ mcp, page, tabId }) {
  await page.evaluate("void document.querySelector('#autocomplete').focus()");
  await assertOutcome(mcp, { name: 'browser_keyboard', args: { tabId, text: 'ap', pacing: 20 } }, async (receipt) => {
    assert.equal(await fieldValue(page, '#autovalue'), 'ap');
    assert.equal(await fieldValue(page, '#autokeys'), 'ap', 'the keydown handler saw each character in order');
    assert.equal(await fieldValue(page, '#suggestion'), 'apple');
    assert.deepEqual(await entryCaret(page), [2, 2]);
    if (receipt.trusted === false) assert.match(receipt.observed, /synthetic/);
  });
  await page.evaluate(
    "(() => { const el = document.querySelector('#autocomplete'); el.value = 'zz'; el.select(); })()",
  );
  await assertOutcome(mcp, { name: 'browser_keyboard', args: { tabId, text: 'ap', pacing: 20 } }, async () => {
    assert.equal(await fieldValue(page, '#autocomplete'), 'ap', 'typing replaced the selection');
    assert.deepEqual(await entryCaret(page), [2, 2]);
  });
  await page.evaluate("document.querySelector('#autocomplete').value = ''");
  await assertOutcome(
    mcp,
    { name: 'browser_keyboard', args: { tabId, text: 'café', pacing: 20 } },
    async ({ insertedCharacters }) => {
      assert.equal(await fieldValue(page, '#autocomplete'), 'café');
      assert.equal(insertedCharacters, 1, 'the character outside the key layout is inserted');
      assert.deepEqual(await entryCaret(page), [4, 4]);
    },
  );
}

async function pacedGuards({ mcp, page, tabId }) {
  await page.evaluate(
    "(() => { document.querySelector('#autocomplete').value = ''; document.querySelector('#follow-up').value = ''; document.querySelector('#autocomplete').focus(); })()",
  );
  await assertOutcome(mcp, { name: 'browser_keyboard', args: { tabId, text: 'abc', pacing: 25 } }, async () => {
    assert.equal(await fieldValue(page, '#autocomplete'), 'ab');
    assert.equal(await fieldValue(page, '#follow-up'), 'c', 'the rest followed the focus move');
  });
  await page.evaluate("void document.querySelector('#secret').focus()");
  assertToolError(
    await mcp.callRaw('browser_keyboard', { tabId, text: 'x', pacing: 10 }),
    'Complete this sensitive action manually.',
  );
  assert.equal(await fieldValue(page, '#secret'), '', 'the sensitive field received no typed value');
}

async function pacedTyping(fixture) {
  await pacedEntry(fixture);
  await pacedGuards(fixture);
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
    await editingKeys(fixture, frame);
    await pacedTyping(fixture);
    await pointer(fixture, frame);
  },
};
