import { createController } from './controller.js';
import { createNativeCompanion } from './native-companion.js';
import { createWorkflows } from './workflows.js';
import { createTabActions } from './tabs.js';
import { bindPanelConnections } from './panel-router.js';

function startWorkflows(api, browser, controller, onChange) {
  const workflows = createWorkflows({
    browser,
    controller,
    storage: api.storage.local,
    alarms: api.alarms,
    onChange,
    notify: async (title, message) => {
      if (await api.permissions.contains({ permissions: ['notifications'] })) {
        // The background entry sits in a browser folder, so resolve the icon from the package root.
        const iconUrl = api.runtime.getURL('icons/128.png');
        await api.notifications.create({ type: 'basic', title, message, iconUrl });
      }
    },
  });
  api.alarms.onAlarm.addListener((alarm) => {
    workflows.onAlarm(alarm).catch(console.error);
  });
  api.webNavigation.onCompleted.addListener((event) => {
    workflows.pageLoaded(event).catch(() => {});
  });
  api.runtime.onMessage.addListener((message, sender) => {
    if (message?.type === 'ainsep-recorded-step' && sender.id === api.runtime.id) workflows.receive(message, sender);
  });
  workflows.restoreAlarms().catch(console.error);
  return workflows;
}

function bindTabEvents(api, { controller, notify, visual, dialogs, bindDetach }) {
  api.tabs.onRemoved.addListener((id) => controller.release(id));
  api.tabs.onReplaced?.addListener((_added, removed) => controller.release(removed));
  api.tabs.onUpdated.addListener((id, changes) => {
    controller.tabChanged(id, changes);
    if (changes.url || changes.title || changes.status) notify();
  });
  api.tabs.onActivated.addListener(notify);
  bindDetach?.(visual);
  api.webNavigation.onCommitted.addListener((event) => {
    controller.frameChanged(event);
    if (event.frameId === 0) {
      void visual?.navigation(event.tabId);
      void dialogs?.stop(event.tabId)?.catch(() => {});
    }
  });
  api.permissions.onRemoved.addListener(notify);
}

export function startBackground(
  { api, platform, panelPath, makeBrowser, makeDialogs, nativeInput, makeVisual, bindDetach },
  { newId = () => crypto.randomUUID() } = {},
) {
  const panels = new Set();
  const notify = () => {
    for (const panel of panels) {
      try {
        panel.postMessage({ event: 'changed' });
      } catch {
        panels.delete(panel);
      }
    }
  };
  const dialogs = makeDialogs?.(notify);
  const browser = { ...makeBrowser(), ...createTabActions(api), ...nativeInput?.(dialogs) };
  const controller = createController(browser, {
    onChange: notify,
    onOperation: (event) => workflows.record(event),
    onInvalidated: (tabId, reason) => {
      if (reason === 'navigating') void visual?.navigation(tabId);
      else void visual?.stopTab(tabId);
      void dialogs?.stop(tabId)?.catch(() => {});
    },
  });
  const visual = makeVisual?.({ browser, controller, onChange: notify });
  const workflows = startWorkflows(api, browser, controller, notify);
  const native = createNativeCompanion(api, { platform, controller, onChange: notify });
  api.runtime.onStartup.addListener(native.restore);
  void native.restore();
  bindPanelConnections(api.runtime, panelPath, {
    panels,
    newId,
    browser,
    controller,
    platform,
    workflows,
    native,
    visual,
  });
  bindTabEvents(api, { controller, notify, visual, dialogs, bindDetach });
}
