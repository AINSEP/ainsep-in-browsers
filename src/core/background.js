import { openAlert } from './alerts.js';
import { createController } from './controller/index.js';
import { createNativeCompanion } from './native-companion.js';
import { createWorkflows } from './workflows.js';
import { createTaskHistory } from './task-history.js';
import { createSidebarTasks } from './sidebar-tasks.js';
import { createModelKeys } from './model-keys.js';
import { createAgentChat } from './agent-chat.js';
import { bindPanelConnections } from './panel-router.js';
import { createSettingsControl } from './settings.js';
import { createPageSharing } from './page-sharing.js';

async function settleAndReport(run, fallback = 'Background operation failed.') {
  try {
    await run();
  } catch (error) {
    console.error(error instanceof Error ? error.message : fallback);
  }
}

function bindWorkflowEvents(events, { workflows, controller, tasks }) {
  events.onAlarm((alarm) => {
    void settleAndReport(() => workflows.onAlarm(alarm), 'Workflow alarm failed.');
    void settleAndReport(() => tasks.onAlarm(alarm), 'Sidebar task storage failed.');
  });
  events.onNavigationCompleted((event) => {
    void controller.completeHandoffAfterNavigation(event);
    workflows.pageLoaded(event).catch(() => {});
  });
  events.onRecordedStep(workflows.receive);
}

function bindTabEvents(events, { controller, browser, notify, visual, devtools, performance, pageSharing }) {
  events.onTabRemoved((id) => {
    pageSharing.cancelTab(id);
    controller.tabClosed(id);
  });
  events.onTabReplaced((added, removed) => {
    pageSharing.cancelTab(removed);
    controller.tabClosed(removed, added);
  });
  events.onPopupOpened(controller.popupOpened);
  events.onTabUpdated((id, changes) => {
    controller.tabChanged(id, changes);
    if (changes.url) void browser.followTabAddress(id);
    if (changes.url || changes.title || changes.status || changes.favIconUrl !== undefined) notify();
  });
  events.onTabActivated((event) => {
    pageSharing.switchTab(event);
    notify();
  });
  events.onNavigationCommitted((event) => {
    controller.frameChanged(event);
    devtools?.navigationCommitted?.(event);
    performance?.navigationCommitted(event);
    if (event.frameId === 0) {
      pageSharing.cancelTab(event.tabId);
      void settleAndReport(() => visual?.navigation(event.tabId));
    }
  });
  events.onPageLoadFailed(controller.pageLoadFailed);
  events.onPermissionAdded(notify);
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

function createBackgroundController(ports, options, services) {
  const { dialogs, taskHistory, notify } = services;
  const recordWorkflowStep = (event) => services.workflows.record(event);
  return createController(
    {
      ...ports,
      dialogs,
      taskHistory,
      sessionStorage: ports.storage.session,
      agentChat: {
        call: (request) => services.agentChat.call(request),
      },
      shortcuts: { call: (input) => services.workflows.shortcut(input) },
      settings: { call: (request) => services.settings.call(request) },
      recording: ports.recording && {
        call: (input) =>
          services.visual.call({
            ...input,
            sessionKey: services.controller.agentSessionKey(input.owner),
          }),
      },
    },
    {
      ...options,
      validateCall: ports.capabilities.validateCall,
      onChange() {
        notify();
        updateShareMenu(services);
        void settleAndReport(() => services.tasks?.checkpoint(), 'Sidebar task storage failed.');
      },
      onDisconnect: (owner) => {
        void settleAndReport(() => services.visual?.disconnect?.(owner));
        services.agentChat.disconnect(owner);
        services.pageSharing.disconnect(owner);
      },
      onOperation: recordWorkflowStep,
      onUnsupportedWorkflowStep: recordWorkflowStep,
      onInvalidated: (tabId, reason) => {
        if (reason === 'released') services.workflows.tabReleased(tabId);
        else void settleAndReport(() => services.visual?.navigation(tabId));
      },
    },
  );
}

function updateShareMenu({ shareMenu, controller }) {
  if (!shareMenu) return;
  void shareMenu.update(controller.stateFor().agents.map(({ id, label }) => ({ id, label })));
}

/** @param {import('./ports.js').Ports} ports */
export function startBackground(ports, options = {}) {
  const { newId = () => crypto.randomUUID() } = options;
  const { events, recording, ui } = ports;
  const panels = new Set();
  const panelOwners = new Map();
  const notify = () => notifyPanels(panels);
  const dialogs = ports.dialogs?.(notify, options);
  const taskHistory = createTaskHistory(ports.storage.local, { ...options, newId, onChange: notify });
  const services = { ...ports, panels, panelOwners, newId, dialogs, taskHistory, notify, timers: options };
  const controller = createBackgroundController(ports, options, services);
  const visual = recording?.create(controller, notify, options);
  const workflows = createWorkflows(ports, { ...options, controller, onChange: notify });
  const native = createNativeCompanion(ports, { ...options, controller, onChange: notify });
  const modelKeys = createModelKeys(ports, { secrets: native.secrets, newId, onChange: notify });
  const tasks = createSidebarTasks(ports, {
    modelKeys,
    controller,
    history: taskHistory,
    notify,
    fetcher: options.fetcher,
    request: ports.requestModel,
    onIdle: (owner) => {
      if (!panelOwners.has(owner)) controller.disconnect(owner);
    },
  });
  const agentChat = createAgentChat(ports, { ...options, tasks, newId });
  const settings = createSettingsControl(services, options);
  const pageSharing = createPageSharing({ ...services, agentChat, controller }, { newId });
  bindBackgroundEvents(
    events,
    Object.assign(services, {
      controller,
      visual,
      workflows,
      native,
      tasks,
      modelKeys,
      agentChat,
      settings,
      pageSharing,
    }),
  );
  // A service worker or event page can wake without an install or browser startup event.
  void settleAndReport(() => ports.browser.clearOrphanedTabGroups());
  ui.installActionBehavior();
  // Worker start also follows an install or update, when open tabs do not yet have the manifest script.
  void settleAndReport(() => ports.browser.injectContextPointers());
  void settleAndReport(() => workflows.restoreAlarms(), 'Workflow alarm failed.');
  void settleAndReport(() => tasks.restore(), 'Sidebar task storage failed.');
  void native.restore();
}

function bindPageSharing({ pageSharing, shareMenu, ui }) {
  shareMenu?.attach(async (request) => {
    const { windowId } = request.tab;
    // Open the sidebar during the menu's user gesture so a disconnected user can see the notice.
    if (!request.owner) void ui.openSidebar?.(windowId);
    try {
      await pageSharing.send(request);
      pageSharing.notice(windowId, 'pageSendComplete');
    } catch (error) {
      const key = error.message === 'pagePictureUseMenu' ? 'pagePictureUnavailable' : error.message;
      pageSharing.notice(windowId, key);
    }
  });
}

function bindBackgroundEvents(events, services) {
  const { browser, native, visual } = services;
  const startup = () => settleAndReport(() => Promise.all([browser.clearOrphanedTabGroups(), native.start()]));
  events.onStartup(startup);
  events.onInstalled(startup);
  events.onAlarm(native.onAlarm);
  bindPanelConnections(events, services);
  events.onTabDetached?.((tabId) => {
    void settleAndReport(() => visual?.stopTab(tabId));
  });
  bindTabEvents(events, services);
  if (services.performance) events.onPerformance(services.performance.receive);
  bindWorkflowEvents(events, services);
  bindPageSharing(services);
  events.onNotificationClicked((id) => settleAndReport(() => openAlert(services, id)));
}
