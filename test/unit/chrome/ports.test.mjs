import assert from 'node:assert/strict';
import test from 'node:test';
import { createChromePorts } from '../../../src/chrome/ports.js';

test('Chrome opens the alert sidebar for the window in the notification', async (t) => {
  const open = t.mock.fn(async () => {});
  const update = t.mock.fn(async (id) => ({ id }));
  const { ui } = createChromePorts({ windows: { update }, sidePanel: { open } });
  await ui.openAlertSidebar(42);
  assert.deepEqual(update.mock.calls[0].arguments, [42, { focused: true }]);
  assert.deepEqual(open.mock.calls[0].arguments, [{ windowId: 42 }]);
});

test('Chrome forwards the debugger tab ID and absorbs an unavailable panel behavior', async (t) => {
  const onDetach = { addListener: t.mock.fn() };
  const setPanelBehavior = t.mock.fn(async () => {
    throw new Error('The side panel is unavailable.');
  });
  const api = { debugger: { onDetach }, sidePanel: { setPanelBehavior } };
  const ports = createChromePorts(api);
  const listener = t.mock.fn();
  ports.events.onTabDetached(listener);
  const [detach] = onDetach.addListener.mock.calls[0].arguments;
  detach({ tabId: 7 }, 'target_closed');
  assert.deepEqual(listener.mock.calls[0].arguments, [7], 'the detach event forwards only the tab ID');
  createChromePorts({}).events.onTabDetached(listener);
  assert.equal(listener.mock.callCount(), 1, 'an absent debugger does not synthesize a detach event');

  assert.equal(await ports.ui.installActionBehavior(), undefined, 'a vendor rejection is absorbed');
  assert.deepEqual(
    setPanelBehavior.mock.calls[0].arguments,
    [{ openPanelOnActionClick: true }],
    'Chrome is asked to open the panel from the action',
  );
});

test('Chrome installs one download listener on first access to the file port', () => {
  const listeners = new Set();
  const ports = createChromePorts({ downloads: { onChanged: { addListener: (listener) => listeners.add(listener) } } });
  assert.equal(listeners.size, 0, 'constructing the adapter leaves downloads untouched');

  const files = ports.files;
  assert.equal(listeners.size, 1, 'the file port connects to the download event');
  assert.equal(ports.files, files, 'later accesses reuse the same file port');
  assert.equal(listeners.size, 1, 'later accesses register no additional listener');
});
