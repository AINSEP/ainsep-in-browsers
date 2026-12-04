import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';

async function run({ mcp, fixture, openFixture, findPage, waitFor }) {
  const first = await openFixture();
  const alternate = fixture.otherUrl('/');
  const { tabId } = await mcp.call('browser_open', { url: alternate });
  const second = { tabId, page: await findPage(alternate) };
  await waitFor(() => second.page.evaluate('Boolean(document.querySelector("#result"))'), 'second fixture to render');
  assert.notEqual(first.tabId, second.tabId);
  const handoff = (action) => mcp.call('browser_handoff', { action });
  assert.deepEqual(await handoff('pause_task'), { paused: true });
  const click = ({ tabId }) => mcp.call('browser_click', { tabId, selector: '#apply' });
  const clicks = Promise.all([click(first), click(second)]);
  const read = ({ page }) => page.evaluate('document.querySelector("#result").textContent');
  try {
    // Give both queued calls time to cross the native bridge while checking that neither dispatches.
    const paused = await Promise.race([clicks.then(() => false), setTimeout(300, true)]);
    assert.equal(paused, true);
    assert.deepEqual(await Promise.all([read(first), read(second)]), ['Waiting', 'Waiting']);
  } finally {
    assert.deepEqual(await handoff('resume_task'), { paused: false });
  }
  assert.ok((await clicks).every(({ dispatched }) => dispatched === true));
  assert.notEqual(await read(first), 'Waiting');
  assert.notEqual(await read(second), 'Waiting');
}

export const pauseTask = {
  id: 'pause-task',
  title: 'Pause and resume tool calls across two tabs in one session',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
