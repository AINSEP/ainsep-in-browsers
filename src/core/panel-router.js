import { withBrowserDeadline } from './browser-deadline.js';
import { webUrl } from './urls.js';

async function state(
  { windowId },
  { browser, controller, panel, workflows, native, visual, deadline, taskHistory, tasks: sidebarTasks },
) {
  const active = await deadline(browser.activeTab(windowId), 'The browser did not return the active tab.');
  const url = webUrl(active?.url);
  const [embeds, workflowState, companionProfile, tasks, hasSiteAccess] = await Promise.all([
    active ? deadline(controller.embeddedFrames(active.id), 'Embedded frames did not respond.').catch(() => []) : [],
    deadline(workflows.state(), 'Workflow storage did not respond.').catch(() => undefined),
    native.profile().catch(() => undefined),
    taskHistory && deadline(taskHistory.list(), 'Task history did not respond.').catch(() => []),
    url ? deadline(browser.hasAccess(url), 'Site permissions did not respond.').catch(() => false) : false,
  ]);
  const state = controller.stateFor(panel, active);
  return {
    ...state,
    running: runningCounts({ workflows, visual, tasks: sidebarTasks }, state.agents),
    embeds,
    nativeStatus: native.status,
    nativeEnabled: native.enabled,
    companionProfile,
    hasSiteAccess,
    ...(tasks && { tasks }),
    ...(sidebarTasks && { chat: sidebarTasks.state(windowId) }),
    visualActive: visual?.active() ?? false,
    workflows: workflowState,
  };
}

function runningCounts({ tasks, workflows, visual }, agents = []) {
  const counts = workflows.runningCounts?.() ?? { workflows: 0, recordings: 0 };
  return {
    tasks: tasks?.runningCount() ?? 0,
    agents: agents.filter(({ acting }) => acting).length,
    workflows: counts.workflows,
    recordings: counts.recordings + Number(Boolean(visual?.active())),
  };
}

async function stopAll(_request, context) {
  const { controller, panel, workflows, visual, tasks, agentChat, native } = context;
  const agents = controller.stateFor(panel).agents ?? [];
  const counts = runningCounts(context, agents);
  for (const { id, acting } of agents) if (acting) native.stopClient(id);
  agentChat?.stop();
  tasks?.stop();
  controller.stop();
  await Promise.all([workflows.pause(), visual?.stopAll()]);
  return counts;
}

async function runPanelCall(id, { calls, signal }, run) {
  const call = new AbortController();
  calls.set(id, call);
  try {
    return await run(AbortSignal.any([signal, call.signal]));
  } finally {
    calls.delete(id);
  }
}

async function call(request, context) {
  const { controller, panel, capabilities } = context;
  const { name } = request;
  const args = capabilities.validateCall(name, request.args);
  return runPanelCall(request.id, context, (signal) => controller.call(panel, name, { args, signal }));
}

function checkActiveTab(tab, request) {
  if (tab?.id !== request.tabId) throw new Error('The active tab changed.');
}

const commands = {
  state,
  call,
  'start-chat': ({ windowId, prompt }, { panel, tasks }) => tasks.start({ windowId, owner: panel, prompt }),
  'agent-chat': (request, { agentChat, native }) => agentChat.send(request, native),
  'clear-chat': ({ windowId }, { tasks, agentChat }) => {
    agentChat?.clear(windowId);
    return tasks.clear(windowId);
  },
  cancel: ({ callId }, { calls }) => calls.get(callId)?.abort(),
  share: async (request, { controller, panel, panelDocumentId }) => {
    await controller.share({ ...request, panel, owner: request.owner || panel, panelDocumentId });
  },
  'share-embedded': async (request, { browser, controller, panel, panelDocumentId }) => {
    checkActiveTab(await browser.activeTab(request.windowId), request);
    const { tabId, rootDocumentId, documentId, origin, enabled } = request;
    await controller.shareEmbeddedFromPanel(
      { tabId, rootDocumentId, documentId, origin, enabled: enabled === true },
      { owner: panel, documentId: panelDocumentId },
    );
  },
  attachments: async ({ tabId, origin, files }, { controller }) => {
    await controller.attachFiles(tabId, origin, files);
  },
  'workflow-record': async ({ tabId }, { workflows, panel }) => {
    await workflows.start({ tabId, panel });
  },
  'workflow-save': async ({ name }, { workflows }) => {
    await workflows.saveRecording(name);
  },
  'workflow-cancel': (_request, { workflows }) => {
    workflows.cancelRecording();
  },
  'workflow-check-create': async ({ tabId, name, phrase }, { workflows, panel }) => {
    await workflows.createCheck({ tabId, panel, name, phrase });
  },
  'workflow-run': ({ workflowId, tabId, values }, { workflows, panel, signal }) =>
    workflows.replay({ id: workflowId, tabId, panel, values, signal }),
  'workflow-check': ({ workflowId }, { workflows }) => workflows.check(workflowId),
  'workflow-schedule': async ({ workflowId, minutes }, { workflows }) => {
    await workflows.schedule(workflowId, minutes);
  },
  'workflow-remove': async ({ workflowId }, { workflows }) => {
    await workflows.remove(workflowId);
  },
  'workflow-resume': async (_request, { workflows }) => {
    await workflows.resume();
  },
  'visual-start': ({ tabId, windowId, followNavigation, pointerOverlay }, { visual, panel }) => {
    if (!visual) throw new Error('Clip recording is unavailable in this browser.');
    return visual.start({
      panel,
      tabId,
      windowId,
      followNavigation: followNavigation === true,
      pointerOverlay: pointerOverlay === true,
    });
  },
  'visual-frame': ({ recordingId }, { visual, panel }) => {
    if (!visual) throw new Error('Clip recording is unavailable in this browser.');
    return visual.frame(panel, recordingId);
  },
  'visual-stop': async ({ recordingId }, { visual, panel }) => {
    await visual?.stopOwned(panel, recordingId);
  },
  stop: stopAll,
  'stop-agent': ({ owner }, { native }) => native.stopClient(owner),
  release: async (request, { browser, controller }) => {
    checkActiveTab(await browser.activeTab(request.windowId), request);
    controller.release(request.tabId);
  },
  review: ({ approvalId, allow }, { controller }) => {
    controller.finishApproval(approvalId, allow === true);
  },
  'take-over': async (request, { browser, controller }) => {
    checkActiveTab(await browser.activeTab(request.windowId), request);
    return controller.takeOver(request.tabId);
  },
  'resume-handoff': async (request, { browser, controller }) => {
    checkActiveTab(await browser.activeTab(request.windowId), request);
    if (!controller.resumeHandoff) throw new Error('No handoff is pending.');
    await controller.resumeHandoff(request.handoffId, request.tabId);
  },
  connect: async (_request, { native }) => {
    await native.setEnabled(true);
  },
  disconnect: async (_request, { native }) => {
    await native.setEnabled(false);
  },
  'companion-profile': async ({ profile }, { native }) => {
    await native.setProfile(profile);
  },
};

async function handleRequest(port, request, context) {
  try {
    const type = request.type;
    if (typeof type !== 'string' || !Object.hasOwn(commands, type)) throw new Error('Unknown panel request.');
    const response = commands[type](request, context);
    const result = response instanceof Promise ? await response : response;
    if (!context.signal.aborted) port.post({ id: request.id, result });
  } catch (error) {
    if (context.signal.aborted) return;
    try {
      port.post({ id: request.id, error: error.message });
    } catch {
      // A detached panel cannot receive an error reply either.
    }
  }
}

function registerOwner(owners, owner) {
  owners.set(owner, (owners.get(owner) ?? 0) + 1);
}

function unregisterOwner({ controller, taskHistory, tasks, panelOwners }, owner) {
  const remaining = panelOwners.get(owner) - 1;
  if (remaining) {
    panelOwners.set(owner, remaining);
    return;
  }
  panelOwners.delete(owner);
  if (!tasks?.hasOwner(owner)) {
    controller.disconnect(owner);
    taskHistory?.disconnect(owner);
  }
}

function routePanelRequest(port, context) {
  return async (request) => {
    if (context.tasks) await context.tasks.ready.catch(() => {});
    if (context.signal.aborted) return;
    const owner = context.tasks?.owner(request.windowId);
    if (owner && owner !== context.panel) {
      unregisterOwner(context, context.panel);
      context.panel = owner;
      registerOwner(context.panelOwners, owner);
    }
    return handleRequest(port, request, context);
  };
}

export function bindPanelConnections(events, services) {
  const {
    panels,
    newId,
    controller,
    visual,
    panelOwners = new Map(),
    timers: { setTimeout, clearTimeout } = {},
  } = services;
  const deadline = (promise, message) => withBrowserDeadline(promise, message, { setTimeout, clearTimeout });
  events.onPanelConnect((port, panelDocumentId) => {
    const panel = `panel:${newId()}`;
    const abort = new AbortController();
    const calls = new Map();
    try {
      controller.connect(panel, 'Ainsep sidebar');
    } catch {
      port.disconnect();
      return;
    }
    const context = { ...services, panelOwners, deadline, panel, panelDocumentId, calls, signal: abort.signal };
    registerOwner(panelOwners, panel);
    panels.add(port);
    port.onClose(() => {
      panels.delete(port);
      abort.abort();
      unregisterOwner(context, context.panel);
      void visual?.stopPanel(context.panel);
    });
    port.onMessage(routePanelRequest(port, context));
  });
}
