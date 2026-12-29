import assert from 'node:assert/strict';
import { assertToolError, clickFixture } from './helpers.mjs';

const blocked =
  'Another extension has a frame in this page, so Chrome blocks the debugger on this tab. ' +
  'Close that extension’s menu or panel in the page, or turn the extension off for this site, then retry. ' +
  'Snapshots and clicks by ref still work.';

// Chrome treats an extension frame that cannot load the same way as another extension's inline menu.
const insertFrame = `void (() => {
  const frame = document.createElement('iframe');
  frame.id = 'foreign';
  frame.src = 'chrome-extension://invalid/';
  document.body.append(frame);
})()`;

export const foreignExtensionFrame = {
  id: 'foreign-extension-frame',
  title: 'Debugger tools explain another extension’s frame and recover once it is gone',
  browsers: ['chrome'],
  dpr: [1],
  async run(session) {
    const { mcp, openFixture, waitFor } = session;
    const { tabId, page } = await openFixture('/');
    const evaluate = () => mcp.callRaw('browser_evaluate', { tabId, expression: '1 + 1' });
    // Sharing automatically holds the debugger, so stopping the watch later makes Chrome refuse the detach.
    assert.equal((await mcp.call('browser_dialog', { tabId, action: 'status' })).watching, true);
    await page.evaluate(insertFrame);
    const refused = await waitFor(async () => {
      const result = await evaluate();
      return result.isError && result;
    }, 'Chrome to block the debugger');
    assertToolError(refused, blocked);
    await mcp.call('browser_dialog', { tabId, action: 'stop' });
    assertToolError(await evaluate(), blocked);
    const { frames } = await mcp.call('browser_snapshot', { tabId });
    assert.ok(frames[0].elements.length, 'The snapshot still reads the page.');

    await page.evaluate("document.querySelector('#foreign').remove()");
    const recovered = await waitFor(async () => {
      const result = await evaluate();
      return !result.isError && result;
    }, 'the debugger to work after the frame is gone');
    assert.equal(recovered.structuredContent.value, '2');
    const network = mcp.tools.find(({ name }) => name === 'browser_network');
    assert.match(network.description, /startup request metadata/u);
    await mcp.call('browser_network', { tabId });
    await clickFixture(session, { tabId, page });
    session.note(
      'Chrome blocked debugger commands while the foreign frame was present. Normal network tracking and page interaction recovered after removal.',
    );
  },
};
