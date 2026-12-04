import { createController } from './controller/index.js';
import { createNativeCompanion } from './native-companion.js';
import { createWorkflows } from './workflows.js';
import { bindPanelConnections } from './panel-router.js';

function reportWorkflowAlarmError(error) {
  console.error(error instanceof Error ? error.message : 'Workflow alarm failed.');
}

function bindWorkflowEvents(events, workflows) {
  events.onAlarm((alarm) => {
    workflows.onAlarm(alarm).catch(reportWorkflowAlarmError);
  });
  events.onNavigationCompleted((event) => {
    workflows.pageLoaded(event).catch(() => {});
  });
  events.onRecordedStep(workflows.receive);
}

function bindTabEvents(events, { controller, notify, visual, dialogs }) {
  events.onTabRemoved((id) => controller.release(id));
  events.onTabReplaced((_added, removed) => controller.release(removed));
  events.onTabUpdated((id, changes) => {
    controller.tabChanged(id, changes);
    if (changes.url || changes.title || changes.status) notify();
  });
  events.onTabActivated(notify);
  events.onNavigationCommitted((event) => {
    controller.frameChanged(event);
    if (event.frameId === 0) {
      void visual?.navigation(event.tabId);
      void dialogs?.stop(event.tabId)?.catch(() => {});
    }
  });
  events.onPermissionRemoved(notify);
}

function notifyPanels(panels) {
  for (const panel of panels) {
    try {
      panel.post({ event: 'changed' });
    } catch {
      panels.delete(panel);
    }
  }
}

/** @param {import('./ports.js').Ports} ports */
export function startBackground(ports, options = {}) {
  const { newId = () => crypto.randomUUID() } = options;
  const { browser, capabilities, events, recording, ui } = ports;
  const panels = new Set();
  const notify = () => notifyPanels(panels);
  const dialogs = ports.dialogs?.(notify, options);
  const controller = createController(
    { ...ports, dialogs },
    {
      ...options,
      onChange: notify,
      onOperation: (event) => workflows.record(event),
      onInvalidated: (tabId, reason) => {
        if (reason === 'navigating') {
          void visual?.navigation(tabId);
        } else {
          void visual?.stopTab(tabId);
          // Tracking continues across navigations of a shared tab. Reads filter by the current site.
          void ports.devtools?.stopLog(tabId).catch(() => {});
        }
        void dialogs?.stop(tabId)?.catch(() => {});
      },
    },
  );
  const visual = recording?.create(controller, notify, options);
  const workflows = createWorkflows(ports, { ...options, controller, onChange: notify });
  const native = createNativeCompanion(ports, { ...options, controller, onChange: notify });
  events.onStartup(native.restore);
  bindPanelConnections(events, {
    panels,
    newId,
    browser,
    controller,
    capabilities,
    workflows,
    native,
    visual,
    timers: options,
  });
  events.onTabDetached?.((tabId) => {
    void visual?.stopTab(tabId);
  });
  bindTabEvents(events, { controller, notify, visual, dialogs });
  bindWorkflowEvents(events, workflows);
  ui.installActionBehavior();
  workflows.restoreAlarms().catch(reportWorkflowAlarmError);
  void native.restore();
}
