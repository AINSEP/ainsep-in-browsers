import assert from 'node:assert/strict';
import { panelRequest } from '../../panel-request.mjs';
import { assertOutcome, fixtureRef } from './helpers.mjs';

const events = (page) => page.evaluate('JSON.stringify(mouseEvents)').then(JSON.parse);

function pointAt(page, id) {
  return page.evaluate(`(() => {
    const { x, y } = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect();
    return { x: Math.ceil(x + 10), y: Math.ceil(y + 10) };
  })()`);
}

async function modifiedClicks({ browser, mcp }, { tabId, page }) {
  const ref = await fixtureRef(mcp, tabId, 'Select items');
  const trusted = browser === 'chrome';
  const name = 'browser_click';
  await assertOutcome(mcp, { name, args: { tabId, ref, modifiers: ['shift'] } }, async () => {
    assert.deepEqual(JSON.parse(await page.evaluate('JSON.stringify(selectedItems)')), [1, 2, 3]);
    assert.ok((await events(page)).some((event) => event.name === 'click' && event.shift && event.trusted === trusted));
  });
  await mcp.call(name, { tabId, ref, modifiers: ['ctrl', 'meta'] });
  assert.deepEqual(JSON.parse(await page.evaluate('JSON.stringify(selectedItems)')), [1, 2, 3, 5]);

  const point = await pointAt(page, 'pick');
  const { screenshotId } = await mcp.call('browser_screenshot', { tabId });
  assert.ok(screenshotId, 'The focused tab did not return a usable screenshot ID.');
  await assertOutcome(
    mcp,
    {
      name: 'browser_pointer',
      args: { tabId, screenshotId, gesture: 'middle', point, modifiers: ['alt'] },
    },
    async () => {
      const pickEvents = (await events(page)).filter((event) => event.id === 'pick');
      assert.equal(pickEvents.filter((event) => event.name === 'click').length, 2);
      const aux = pickEvents.find((event) => event.name === 'auxclick');
      assert.deepEqual([aux?.button, aux?.alt, aux?.trusted], [1, true, trusted]);
    },
  );
  if (trusted) {
    const popup = await mcp.call(name, { tabId, selector: '#popup', gesture: 'middle' });
    assert.ok(popup.childTabId, JSON.stringify(popup));
  }
}

async function separateEvents({ mcp }, { tabId, page }) {
  const point = await pointAt(page, 'drag');
  const end = { x: point.x + 105, y: point.y + 30 };
  const name = 'browser_mouse';
  await mcp.call(name, { tabId, action: 'press', point, modifiers: ['shift'] });
  await mcp.call('browser_screenshot', { tabId });
  assert.equal((await events(page)).filter((event) => event.name === 'pointerup' && event.id === 'drag').length, 0);
  const move = await mcp.call(name, { tabId, action: 'move', point: end });
  assert.deepEqual([move.held, move.buttons, move.modifiers], [true, 1, ['shift']]);
  await assertOutcome(mcp, { name, args: { tabId, action: 'release', modifiers: [] } }, async (receipt) => {
    assert.deepEqual([receipt.held, receipt.buttons, receipt.point], [false, 0, end]);
    const drag = (await events(page)).filter((event) => event.id === 'drag');
    assert.ok(drag.some((event) => event.name === 'pointermove' && event.buttons === 1 && event.shift));
    const ups = drag.filter((event) => event.name === 'pointerup');
    assert.equal(ups.length, 1);
    assert.deepEqual([ups[0].buttons, ups[0].shift], [0, false]);
  });
}

export const mouseButtons = {
  id: 'mouse-buttons',
  title: 'Use modifiers, middle-click and separate pointer events with a screenshot during the press',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run(session) {
    const tab = await session.openFixture('/mouse-buttons');
    await session.mcp.call('browser_tab', { tabId: tab.tabId, action: 'focus' });
    await modifiedClicks(session, tab);
    await separateEvents(session, tab);
  },
};

export const stopHeldPointer = {
  id: 'stop-held-pointer',
  title: 'Stop a Chrome press with pointer capture without clicking the button',
  browsers: ['chrome'],
  dpr: [1],
  async run({ mcp, openFixture, panel, waitFor }) {
    const { tabId, page } = await openFixture('/mouse-buttons');
    await mcp.call('browser_tab', { tabId, action: 'focus' });
    await page.evaluate(`(() => {
      const target = document.getElementById('pick');
      target.onpointerdown = event => target.setPointerCapture(event.pointerId);
    })()`);
    const point = await pointAt(page, 'pick');
    const pressed = await mcp.call('browser_mouse', { tabId, action: 'press', point });
    assert.equal(pressed.held, true);
    await panelRequest(panel.evaluate, 'stop');
    await waitFor(
      async () => (await events(page)).some(({ name }) => name === 'pointerup'),
      'the cancelled press to clear',
    );
    assert.equal((await events(page)).filter(({ name }) => name === 'click').length, 0);
  },
};
