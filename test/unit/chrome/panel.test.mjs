// jsdom supplies the DOM from the Chrome panel markup with scripts inactive.
// Screenshot markers use percentage styles, so these interactions need no layout API stubs.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  globals,
  panelChannel,
  panelClock,
  panelDom,
  panelState,
  settle,
  storageChangeEvent,
} from '../../fixtures/panel-dom.mjs';

const image = { mimeType: 'image/jpeg', data: 'YXBwcm92ZWQ=' };
const imageUrl = `data:${image.mimeType};base64,${image.data}`;

test('Chrome binds masked approval previews, screenshots, and recording controls to the panel channel', async (t) => {
  const ui = await panelDom(t, 'chrome');
  const clock = panelClock(t);
  const approval = {
    id: 'screenshot-approval',
    origin: 'https://fixture.test',
    label: 'Sidebar',
    description: 'Review screenshot',
    preview: imageUrl,
    points: [
      { x: -1, y: 0 },
      { x: 2, y: 0 },
      { x: 0, y: -1 },
      { x: 0, y: 2 },
      { x: 0.25, y: 0.75 },
      { x: 0, y: 1 },
      { x: 1, y: 0 },
    ],
  };
  let state = panelState({ active: undefined });
  let screenshotReply = { result: { image } };
  const transport = panelChannel(({ id, type, allow }, receive) => {
    const replies = {
      state: { result: state },
      call: screenshotReply,
      review: allow ? { result: {} } : { error: 'Approval expired' },
    };
    queueMicrotask(() => receive({ id, ...replies[type] }));
  });
  const chrome = {
    runtime: {
      connect({ name }) {
        assert.equal(name, 'ainsep-panel', 'The entry uses the panel transport');
        const channel = transport.connect();
        return {
          name,
          onMessage: { addListener: channel.onMessage },
          onDisconnect: { addListener: channel.onClose },
          postMessage: channel.post,
          disconnect: channel.close,
        };
      },
    },
    windows: { getCurrent: async () => ({ id: 27 }) },
    storage: { onChanged: storageChangeEvent(), local: { get: async () => ({}) } },
  };
  globals(t, {
    browser: undefined,
    chrome,
    document: ui.document,
    window: ui.window,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setRefreshInterval,
  });
  const randomUUID = t.mock.method(ui.window.crypto, 'randomUUID', () => `request-${transport.messages.length + 1}`);
  await import('../../../src/chrome/panel.js?jsdom');
  assert.equal(await clock.run(30), 1, 'The entry schedules its initial state refresh');
  assert.deepEqual(
    transport.messages[0],
    { id: 'request-1', type: 'state', windowId: 27 },
    'The entry uses its default ID source and Chrome window',
  );
  assert.equal(randomUUID.mock.callCount(), 1, 'The state request needs one panel ID');
  assert.equal(ui.node('capture').disabled, true, 'Screenshots are unavailable without a shared tab');
  assert.equal(ui.node('visual-start').disabled, true, 'Recording is unavailable without a shared tab');

  ui.event('capture', 'click');
  await settle();
  assert.equal(transport.messages.length, 1, 'A synthetic click without an active tab sends no capture request');
  assert.equal(ui.node('notice').hidden, true);

  state = panelState({ approvals: [approval] });
  transport.channels[0].receive({ event: 'changed' });
  await clock.run(30);
  assert.equal(ui.node('capture').disabled, false, 'Tab ownership enables screenshot capture');
  assert.equal(
    ui.text('visual-status'),
    'Record a masked clip of the shared tab.',
    'The entry renders the visual recording controls',
  );
  const layer = ui.node('reviews').querySelector('.capture-layer');
  const preview = layer.querySelector('img');
  assert.equal(preview.alt, 'Masked screenshot awaiting approval', 'The approval preview describes its pending status');
  assert.equal(preview.src, imageUrl, 'The approval shows the provided masked image');
  assert.deepEqual(
    [...layer.querySelectorAll('.capture-point')].map((point) => [
      point.style.left,
      point.style.top,
      point.getAttribute('aria-hidden'),
    ]),
    [
      ['25%', '75%', 'true'],
      ['0%', '100%', 'true'],
      ['100%', '0%', 'true'],
    ],
    'Only in-range markers are positioned over the preview and hidden from assistive technology',
  );
  const [allow, decline] = ui.node('reviews').querySelectorAll('button');
  allow.click();
  decline.click();
  await settle();
  assert.deepEqual(
    transport.messages.slice(-2).map(({ type, approvalId, allow }) => ({ type, approvalId, allow })),
    [
      { type: 'review', approvalId: approval.id, allow: true },
      { type: 'review', approvalId: approval.id, allow: false },
    ],
    'Both approval decisions use the exact review ID',
  );
  assert.equal(ui.text('notice-message'), 'Approval expired', 'A rejected review is reported');

  ui.click('settings-tab');
  ui.click('capture');
  await settle();
  const { type, name, args, windowId } = transport.messages.at(-1);
  assert.deepEqual(
    { type, name, args, windowId },
    {
      type: 'call',
      name: 'browser_screenshot',
      args: { tabId: 17 },
      windowId: 27,
    },
    'Capture sends a screenshot request scoped to the shared tab',
  );
  const block = ui.node('screenshot-result');
  const screenshot = block.querySelector('img');
  const link = block.querySelector('a');
  assert.equal(ui.node('pane-settings').hidden, false, 'The screenshot stays in Settings');
  assert.equal(ui.node('notice').hidden, true, 'Starting a capture clears the previous notice');
  assert.equal(screenshot.alt, 'Approved masked screenshot', 'The captured image describes its approved status');
  assert.equal(screenshot.src, imageUrl, 'The captured image is the approved data URL');
  assert.equal(link.href, imageUrl, 'The link downloads the same approved image');
  assert.equal(link.download, 'ainsep-screenshot.jpg', 'The link supplies the download filename');
  assert.equal(ui.node('messages').childElementCount, 0, 'The screenshot is separate from chat');

  screenshotReply = { error: 'Screenshot declined' };
  ui.click('settings-tab');
  ui.click('capture');
  await settle();
  assert.equal(ui.text('notice-message'), 'Screenshot declined', 'Capture errors appear in the panel notice');
  assert.equal(block.querySelector('img'), screenshot, 'A declined capture does not replace the previous image');
  assert.equal(ui.node('pane-settings').hidden, false, 'A capture failure leaves the current pane selected');
  ui.click('stop');
  await settle();
  assert.equal(transport.messages.at(-1).type, 'stop', 'Stop remains bound with the visual feature enabled');
});
